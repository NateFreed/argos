import { describe, expect, test } from "bun:test";
import { dedupe, sameTitle } from "../src/calendar/dedupe";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadFeeds, pollFeeds, syncDeadlines, validateDeadlines, validateFeeds, type FeedConfig } from "../src/calendar/feeds";
import { CalStore, type EventInput } from "../src/calendar/store";
import { openDb } from "../src/db";
import { ics, makeCal, VTZ_CHICAGO, vevent } from "./calendar-helpers";

const T0 = Date.parse("2027-01-04T16:00:00Z");
const H = 3_600_000;

function ev(uid: string, over: Partial<EventInput> = {}): EventInput {
  return { source: "feed-events", sourceUid: uid, title: `Event ${uid}`, start: T0, end: T0 + H, kind: "event", provenance: "test", ...over };
}

describe("store: upsert and removal", () => {
  test("syncFeed adds, updates, leaves alone and removes what vanished", () => {
    const store = new CalStore(openDb(":memory:"));
    expect(store.syncFeed("f", [ev("a"), ev("b"), ev("c")])).toEqual({ added: 3, updated: 0, removed: 0, unchanged: 0 });
    const idA = store.bySourceUid("feed-events", "a")!.id;
    expect(store.syncFeed("f", [ev("a"), ev("b", { title: "Renamed" })])).toEqual({ added: 0, updated: 1, removed: 1, unchanged: 1 });
    expect(store.byFeed("f").map(r => r.title)).toEqual(["Event a", "Renamed"]);
    expect(store.bySourceUid("feed-events", "a")!.id).toBe(idA); // ids survive syncs
    expect(store.bySourceUid("feed-events", "c")).toBeNull();
  });

  test("feeds are separate: syncing one never removes another's rows", () => {
    const store = new CalStore(openDb(":memory:"));
    store.syncFeed("one", [ev("a")]);
    store.syncFeed("two", [ev("b", { source: "feed-classes" })]);
    store.syncFeed("one", []);
    expect(store.byFeed("two")).toHaveLength(1);
    expect(store.byFeed("one")).toHaveLength(0);
  });

  test("the schema lives beside db.ts's migrations without touching user_version", () => {
    const db = openDb(":memory:");
    const before = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    new CalStore(db);
    new CalStore(db); // idempotent
    expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(before);
    const tables = (db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'cal_%'").all() as { name: string }[]).map(t => t.name).sort();
    expect(tables).toEqual(["cal_answers", "cal_classifications", "cal_corrections", "cal_courses", "cal_done", "cal_events", "cal_feeds",
      "cal_questions", "cal_reminders", "cal_series", "cal_series_prefs", "cal_state"]);
  });
});

describe("dedupe across sources", () => {
  test("titles", () => {
    expect(sameTitle("PHIL 101-2 Seminar", "PHIL 101 seminar")).toBe(true);
    expect(sameTitle("Essay 2: Plato's Republic", "Essay 2 – Plato’s Republic due")).toBe(true);
    expect(sameTitle("Career fair", "Career Fair (Main Hall)")).toBe(true);
    expect(sameTitle("Latin reading group", "Opera club")).toBe(false);
  });

  test("one entry per thing, kept from the firmest source, with the others listed", () => {
    const store = new CalStore(openDb(":memory:"));
    store.syncFeed("feed:Classes", [ev("c1", { source: "feed-classes", title: "PHIL 101 Seminar", kind: "class" })]);
    store.syncFeed("invite:x", [ev("x", { source: "email-invite", title: "PHIL 101-2 seminar", kind: "invite", start: T0 + 2 * 60_000, end: T0 + H })]);
    store.insertIfNew("email:m1", ev("s1", { source: "found-in-email", title: "Phil 101 Seminar", status: "suggested" }));
    store.syncFeed("feed:Events", [ev("o", { title: "Opera club" })]); // same time, different thing
    const merged = dedupe(store.range(T0 - H, T0 + 2 * H, ["confirmed", "suggested"]));
    expect(merged.map(m => [m.source, m.title, m.also.map(a => a.source)])).toEqual([
      ["feed-classes", "PHIL 101 Seminar", ["email-invite", "found-in-email"]],
      ["feed-events", "Opera club", []],
    ]);
  });

  test("two sections of one feed at the same time stay two", () => {
    const store = new CalStore(openDb(":memory:"));
    store.syncFeed("f", [ev("a", { title: "Office hours" }), ev("b", { title: "Office hours" })]);
    expect(dedupe(store.range(T0 - H, T0 + H, ["confirmed"]))).toHaveLength(2);
  });
});

describe("calendar feeds: configuration", () => {
  test("a feed list is validated entry by entry; problems never quote a link", () => {
    const r = validateFeeds([
      { name: "Classes", kind: "classes", url: "https://school.example.edu/SECRET/c.ics" },
      { name: " Events ", kind: "EVENTS", url: "webcal://school.example.edu/e.ics" },
      { name: "Mine", kind: "personal", url: "https://cal.example.com/me.ics" },
      { name: "Club", kind: "something-else", url: "https://club.example/x.ics" },
      { name: "", kind: "classes", url: "https://x.example/a.ics" },
      { name: "classes", kind: "classes", url: "https://school.example.edu/SECRET/again.ics" },
      { name: "No link", kind: "events" },
      "junk",
    ]);
    expect(r.feeds.map(f => [f.name, f.kind])).toEqual([["Classes", "classes"], ["Events", "events"], ["Mine", "personal"], ["Club", "other"]]);
    expect(r.problems).toEqual(["feed #5 has no name", 'feed "classes" appears twice', 'feed "No link" has no url', "feed #8 has no name"]);
    expect(JSON.stringify(r.problems)).not.toContain("SECRET");
    expect(validateFeeds({ name: "x" }).problems).toEqual(["the feed list isn't a JSON array"]);
  });

  test("feeds come from HUB_CALENDAR_FEEDS, else feeds.json in the config folder, else none", () => {
    const dir = mkdtempSync(join(tmpdir(), "argos-feeds-"));
    expect(loadFeeds({}, dir)).toEqual({ feeds: [], problems: [] });
    writeFileSync(join(dir, "feeds.json"), JSON.stringify([{ name: "Classes", kind: "classes", url: "https://school.example.edu/c.ics" }]));
    expect(loadFeeds({}, dir).feeds.map(f => f.name)).toEqual(["Classes"]);
    const env = { HUB_CALENDAR_FEEDS: JSON.stringify([{ name: "Events", kind: "events", url: "https://school.example.edu/e.ics" }]) };
    expect(loadFeeds(env, dir).feeds.map(f => f.name)).toEqual(["Events"]); // the environment wins
    expect(loadFeeds({ HUB_CALENDAR_FEEDS: "[{oops https://school.example.edu/SECRET" }, dir)).toEqual({ feeds: [], problems: ["HUB_CALENDAR_FEEDS isn't valid JSON"] });
    writeFileSync(join(dir, "feeds.json"), "not json https://school.example.edu/SECRET");
    expect(loadFeeds({}, dir)).toEqual({ feeds: [], problems: ["feeds.json isn't valid JSON"] });
  });
});

describe("calendar feeds: polling", () => {
  const LINK = "webcal://school.example.edu/calendar/feed/TOKEN-SHOULD-NEVER-BE-LOGGED/courses.ics";
  const feedText = (n: number) => ics("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//t//EN", ...VTZ_CHICAGO,
    ...Array.from({ length: n }, (_, i) => vevent({ UID: `c${i}`, DTSTART: `202701${String(4 + i).padStart(2, "0")}T100000`, DTEND: `202701${String(4 + i).padStart(2, "0")}T111500`, SUMMARY: `PHIL 101-2: [PHIL 101-2] Seminar` })).flat(),
    "END:VCALENDAR");
  const feeds = (...f: FeedConfig[]) => () => ({ feeds: f, problems: [] });

  test("polls with conditional GETs, skips unchanged bodies, removes vanished events, never leaks the link", async () => {
    const store = new CalStore(openDb(":memory:"));
    const calls: { url: string; headers: Record<string, string> }[] = [];
    let body = feedText(12), status = 200;
    const fetch = async (url: string, init: RequestInit) => {
      calls.push({ url, headers: init.headers as Record<string, string> });
      if (status === 0) throw new Error(`Unable to connect: ${url}`);
      if (status === 304) return new Response(null, { status: 304 });
      if (status !== 200) return new Response("oops", { status });
      return new Response(body, { headers: { ETag: '"v2"' } });
    };
    const deps = { readFeeds: feeds({ name: "Classes", kind: "classes", url: LINK }, { name: "Mine", kind: "personal", url: "https://school.example.edu/empty.ics" }), fetch, now: () => T0, box: "box" };
    // Mine returns the same 12 events here; fine for the test. First poll: everything is new.
    let r = await pollFeeds(store, deps);
    expect(r.find(f => f.name === "Classes")).toMatchObject({ status: "synced", events: 12, added: 12 });
    expect(calls[0]!.url.startsWith("https://")).toBe(true); // webcal:// is fetched over https
    const row = store.byFeed("feed:Classes")[0]!;
    expect([row.source, row.kind, row.title, row.course, row.provenance]).toEqual(["feed-classes", "class", "PHIL 101 Seminar", "PHIL 101", "Class schedule · Collected on the box"]);
    expect(store.byFeed("feed:Mine")[0]!.source).toBe("feed-personal");
    expect(store.courseCodes()).toEqual(["PHIL 101"]); // class feeds name the courses

    // Second poll sends the validator; same body is not re-parsed.
    calls.length = 0;
    r = await pollFeeds(store, deps);
    expect(calls[0]!.headers["If-None-Match"]).toBe('"v2"');
    expect(r[0]!.status).toBe("unchanged");

    status = 304;
    expect((await pollFeeds(store, deps))[0]!.status).toBe("not modified");

    // Events that disappear from the feed are removed.
    status = 200; body = feedText(10);
    r = await pollFeeds(store, deps);
    expect(r[0]).toMatchObject({ status: "synced", events: 10, removed: 2 });

    // Errors are recorded without the link, and the job fails so the run log shows it.
    status = 0;
    await expect(pollFeeds(store, deps)).rejects.toThrow("Classes: network error");
    status = 503;
    await expect(pollFeeds(store, deps)).rejects.toThrow("Classes: HTTP 503");
    const all = JSON.stringify(store.feeds()) + JSON.stringify(store.db.query("SELECT * FROM cal_events").all());
    expect(all).not.toContain("TOKEN-SHOULD-NEVER-BE-LOGGED");
    expect(all).not.toContain("school.example.edu");
    expect(store.byFeed("feed:Classes")).toHaveLength(10); // a failed poll keeps what we had
  });

  test("no feeds configured: nothing is fetched and nothing fails", async () => {
    const store = new CalStore(openDb(":memory:"));
    let fetched = 0;
    expect(await pollFeeds(store, { readFeeds: feeds(), fetch: async () => { fetched++; return new Response(""); }, now: () => T0 })).toEqual([]);
    expect(fetched).toBe(0);
  });

  test("a bad link or a config problem fails the run by name, while good feeds still sync", async () => {
    const store = new CalStore(openDb(":memory:"));
    const deps = {
      readFeeds: () => ({ feeds: [{ name: "Classes", kind: "classes" as const, url: "https://school.example.edu/c.ics" }, { name: "Plain", kind: "personal" as const, url: "http://school.example.edu/SECRET.ics" }],
        problems: ['feeds.json: feed "x" has no url'] }),
      fetch: async () => new Response(feedText(2)), now: () => T0,
    };
    const err = await pollFeeds(store, deps).catch(e => e as Error);
    expect((err as Error).message).toBe('feeds.json: feed "x" has no url; Plain: bad link');
    expect((err as Error).message).not.toContain("SECRET");
    expect(store.byFeed("feed:Classes")).toHaveLength(2);
    expect(store.feed("Plain")!.last_error).toBe("the configured link isn't an https or webcal link");
  });

  test("a feed that suddenly comes back empty is only emptied when the next poll agrees", async () => {
    const store = new CalStore(openDb(":memory:"));
    let body = feedText(12);
    const deps = { readFeeds: feeds({ name: "Classes", kind: "classes", url: "https://school.example.edu/c.ics" }), fetch: async () => new Response(body), now: () => T0 };
    await pollFeeds(store, deps);
    body = feedText(0);
    expect((await pollFeeds(store, deps))[0]!.status).toBe("empty, waiting");
    expect(store.byFeed("feed:Classes")).toHaveLength(12);
    expect((await pollFeeds(store, deps))[0]).toMatchObject({ status: "synced", removed: 12 });
  });

  test("a feed taken out of the config takes its events with it; a changed kind is read afresh", async () => {
    const store = new CalStore(openDb(":memory:"));
    let list: FeedConfig[] = [{ name: "Events", kind: "events", url: "https://school.example.edu/s.ics" }];
    const deps = { readFeeds: () => ({ feeds: list, problems: [] }), fetch: async () => new Response(feedText(3)), now: () => T0 };
    await pollFeeds(store, deps);
    expect(store.byFeed("feed:Events").map(r => r.source)).toEqual(["feed-events", "feed-events", "feed-events"]);
    list = [{ name: "Events", kind: "personal", url: "https://school.example.edu/s.ics" }];
    await pollFeeds(store, deps);
    expect(store.byFeed("feed:Events").map(r => r.source)).toEqual(["feed-personal", "feed-personal", "feed-personal"]);
    list = [];
    await pollFeeds(store, deps);
    expect(store.byFeed("feed:Events")).toHaveLength(0);
    expect(store.feeds()).toHaveLength(0);
  });
});

describe("imported deadlines", () => {
  const OUTPUT = {
    tz: "America/Chicago",
    courses: [
      { id: 901, code: "PHIL 101", name: "Ancient Philosophy", term: "Winter 2027", state: "open", ok: true },
      { id: 902, code: "MATH 210", name: "Linear Algebra", term: "Winter 2027", state: "open", ok: false, error: "timeout" },
    ],
    assignments: [
      { courseId: 901, course: "PHIL 101", courseName: "Ancient Philosophy", id: 5, title: "Essay 1", group: "Essays", type: "File", points: 100, due: "2027-01-12T23:59:59", dueText: "Jan 12, 2027 11:59pm", status: null, grade: null, url: "https://lms.school.example/courses/901/assignments/5" },
      { courseId: 901, course: "PHIL 101", id: 6, title: "No due date", due: null },
      { courseId: 901, course: "PHIL 101", id: 7, title: "Bad link", due: "2027-01-20T09:00:00", url: "javascript:alert(1)" },
    ],
  };

  test("the output is validated field by field", () => {
    const v = validateDeadlines({ ...OUTPUT, assignments: [...OUTPUT.assignments, { courseId: "x", id: 1, title: "junk" }, null] });
    expect(v.assignments.map(a => a.id)).toEqual([5, 6, 7]);
    expect(v.assignments[0]!.url).toBe("https://lms.school.example/courses/901/assignments/5");
    expect(v.assignments[2]!.url).toBeNull();
    expect(validateDeadlines({ ...OUTPUT, assignments: [{ ...OUTPUT.assignments[0], url: "http://lms.school.example/x" }] }).assignments[0]!.url).toBeNull();
    expect(() => validateDeadlines({ courses: "nope" })).toThrow();
  });

  test("runs the script, syncs deadlines per course and keeps a course the script couldn't read", async () => {
    const store = new CalStore(openDb(":memory:"));
    store.syncFeed("imported-deadlines:902", [ev("902/1", { source: "imported-deadlines", kind: "deadline", title: "Problem set 1" })]);
    const calls: string[][] = [];
    const run = async (cmd: string[]) => { calls.push(cmd); return { code: 0, stdout: JSON.stringify(OUTPUT), stderr: "" }; };
    const r = await syncDeadlines(store, { run, script: "/opt/deadlines", now: () => T0, box: "box" });
    expect(calls).toEqual([["/opt/deadlines"]]);
    expect(r).toMatchObject({ courses: 1, assignments: 2, failed: ["MATH 210"] });
    const essay = store.bySourceUid("imported-deadlines", "901/5")!;
    expect([essay.kind, essay.course, new Date(essay.start).toISOString(), essay.start === essay.end]).toEqual(["deadline", "PHIL 101", "2027-01-13T05:59:59.000Z", true]);
    expect(essay.provenance).toBe("Imported deadlines, PHIL 101 · Collected on the box");
    expect(store.byFeed("imported-deadlines:902")).toHaveLength(1); // not wiped by a failed course
    expect(store.courseNames().get("PHIL 101")).toBe("Ancient Philosophy");
    expect(JSON.parse(store.state("imported_deadlines_last")!)).toMatchObject({ at: T0, courses: 1, assignments: 2 });
  });

  test("a failing script or bad output fails the run with a short reason", async () => {
    const store = new CalStore(openDb(":memory:"));
    await expect(syncDeadlines(store, { run: async () => ({ code: 2, stdout: "", stderr: "trace\nlogin failed" }), script: "/opt/d", now: () => T0 }))
      .rejects.toThrow("the deadline script exited 2: login failed");
    await expect(syncDeadlines(store, { run: async () => ({ code: 0, stdout: "not json", stderr: "" }), script: "/opt/d", now: () => T0 }))
      .rejects.toThrow("the deadline script's output");
  });
});

describe("registerCalendar", () => {
  test("the hub's own routes still answer after the calendar is added", async () => {
    const { get } = await makeCal();
    expect((await get("/api/health")).status).toBe(200);
    expect((await get("/")).status).toBe(200);
    expect((await get("/api/nope")).status).toBe(404);
  });
});
