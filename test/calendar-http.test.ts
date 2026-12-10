import { describe, expect, test } from "bun:test";
import { statSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ICAL from "ical.js";
import { foldLine } from "../src/calendar/export";
import type { CalStore, EventInput } from "../src/calendar/store";
import { makeCal } from "./calendar-helpers";

const NOW = Date.parse("2027-01-10T18:00:00Z"); // Sun Jan 10, 12:00 CST
const H = 3_600_000;

function seed(store: CalStore) {
  const at = (iso: string) => Date.parse(iso);
  const rows: [string, EventInput][] = [
    ["feed:Classes", { source: "feed-classes", sourceUid: "c1", title: "PHIL 101 Seminar", course: "PHIL 101", kind: "class", start: at("2027-01-11T16:00:00Z"), end: at("2027-01-11T17:15:00Z"), location: "Room 12", provenance: "Class schedule · Collected on the box" }],
    ["imported-deadlines:901", { source: "imported-deadlines", sourceUid: "901/5", title: "Essay 1", course: "PHIL 101", kind: "deadline", start: at("2027-01-12T05:59:00Z"), end: at("2027-01-12T05:59:00Z"), provenance: "Imported deadlines, PHIL 101 · Collected on the box", url: "https://lms.school.example/courses/901/assignments/5" }],
    ["feed:Events", { source: "feed-events", sourceUid: "s1", title: "Founders' Day", kind: "event", allDay: true, startDate: "2027-01-15", endDate: "2027-01-16", start: at("2027-01-15T06:00:00Z"), end: at("2027-01-16T06:00:00Z"), provenance: "Events calendar · Collected on the box" }],
    ["email:m1", { source: "found-in-email", sourceUid: "f1", title: "Career fair", kind: "event", status: "suggested", start: at("2027-01-13T22:00:00Z"), end: at("2027-01-13T23:00:00Z"), provenance: "Found in an email from Career Office · “Spring career fair”" }],
    ["email:m2", { source: "found-in-email", sourceUid: "f2", title: "Phil 101 seminar", kind: "event", status: "suggested", start: at("2027-01-11T16:00:00Z"), end: at("2027-01-11T17:00:00Z"), provenance: "Found in an email from a classmate · “seminar”" }],
  ];
  for (const [feed, e] of rows) store.upsert(feed, e);
}

describe("calendar API", () => {
  test("GET /api/calendar: a week, deduped, each event with where it came from", async () => {
    const { get, store } = await makeCal({ nowMs: NOW });
    seed(store);
    store.saveCourse({ code: "PHIL 101", name: "Ancient Philosophy", offeringId: 901, term: "Winter 2027", state: "open" });
    const res = await get("/api/calendar?view=week&date=2027-01-12");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toContain("default-src 'self'");
    const body = await res.json();
    expect([body.from, body.to]).toEqual(["2027-01-11T00:00:00-06:00", "2027-01-18T00:00:00-06:00"]);
    expect(body.events.map((e: any) => [e.title, e.source, e.status])).toEqual([
      ["PHIL 101 Seminar", "feed-classes", "confirmed"],
      ["Essay 1", "imported-deadlines", "confirmed"],
      ["Career fair", "found-in-email", "suggested"],
      ["Founders' Day", "feed-events", "confirmed"],
    ]);
    const seminar = body.events[0];
    expect(seminar).toMatchObject({ start: "2027-01-11T10:00:00-06:00", end: "2027-01-11T11:15:00-06:00", allDay: false, date: "2027-01-11", courseName: "Ancient Philosophy", provenance: "Class schedule · Collected on the box" });
    expect(seminar.alsoFrom.map((a: any) => a.source)).toEqual(["found-in-email"]);
    expect(body.events[3]).toMatchObject({ allDay: true, date: "2027-01-15", endDate: "2027-01-16" });
  });

  test("day and month views; bad ranges are refused", async () => {
    const { get, store } = await makeCal({ nowMs: NOW });
    seed(store);
    const day = await (await get("/api/calendar?view=day&date=2027-01-11")).json();
    expect(day.events.map((e: any) => e.title)).toEqual(["PHIL 101 Seminar", "Essay 1"]); // Essay 1 is due 11:59 pm on the 11th
    const month = await (await get("/api/calendar?view=month&date=2027-01-20")).json();
    expect([month.from, month.to]).toEqual(["2026-12-28T00:00:00-06:00", "2027-02-01T00:00:00-06:00"]);
    expect((await (await get("/api/calendar?view=day")).json()).from).toBe("2027-01-10T00:00:00-06:00");
    expect((await get("/api/calendar?from=2027-01-01&to=2027-12-31")).status).toBe(400);
    expect((await get("/api/calendar?from=nope")).status).toBe(400);
    expect((await (await get("/api/calendar?view=week&date=2027-01-12&suggested=0")).json()).events.some((e: any) => e.status === "suggested")).toBe(false);
  });

  test("GET /api/deadlines/upcoming", async () => {
    const { get, store } = await makeCal({ nowMs: NOW });
    seed(store);
    const body = await (await get("/api/deadlines/upcoming?days=7")).json();
    expect(body.deadlines.map((d: any) => [d.title, d.course, d.due, d.dueLabel])).toEqual([["Essay 1", "PHIL 101", "2027-01-11T23:59:00-06:00", "Tomorrow at 11:59 pm"]]);
  });

  test("suggestions: accept puts it on the calendar, dismiss hides it; answering anywhere resolves everywhere", async () => {
    const { get, post, store } = await makeCal({ nowMs: NOW });
    seed(store);
    const { suggestions } = await (await get("/api/calendar/suggestions")).json();
    expect(suggestions.map((s: any) => s.title)).toEqual(["Career fair"]); // the seminar guess is already on the calendar
    const id = suggestions[0].id;
    const res = await post(`/api/calendar/suggestions/${id}/accept`);
    expect(res.status).toBe(200);
    expect((await res.json()).event.status).toBe("confirmed");
    expect((await (await get("/api/calendar/suggestions")).json()).suggestions).toHaveLength(0);
    expect(store.get(id)!.status).toBe("confirmed");

    const other = store.bySourceUid("found-in-email", "f2")!.id;
    expect((await post(`/api/calendar/suggestions/${other}/dismiss`)).status).toBe(200);
    expect(store.get(other)!.status).toBe("dismissed");
    const seminarId = store.bySourceUid("feed-classes", "c1")!.id;
    expect((await post(`/api/calendar/suggestions/${seminarId}/accept`)).status).toBe(404); // only suggestions can be answered
    expect((await post(`/api/calendar/suggestions/99999/dismiss`)).status).toBe(404);
  });

  test("access checks: same-origin JSON only for POSTs, like the rest of the hub", async () => {
    const { post, store } = await makeCal({ nowMs: NOW });
    seed(store);
    const id = store.bySourceUid("found-in-email", "f1")!.id;
    const path = `/api/calendar/suggestions/${id}/accept`;
    expect((await post(path, {}, { "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    expect((await post(path, {}, { Origin: "https://evil.example" })).status).toBe(403);
    expect((await post(path, {}, { "Content-Type": "text/plain" })).status).toBe(415);
    expect((await post(path, "x".repeat(9000))).status).toBe(413);
    expect((await post(path, "{not json")).status).toBe(400);
    expect((await post("/api/calendar/export/regenerate", {}, { "Sec-Fetch-Site": "same-site" })).status).toBe(403);
    expect(store.get(id)!.status).toBe("suggested"); // nothing changed
  });

  test("GET /api/calendar/status names the configured feeds and the deadline import, never a link", async () => {
    const { get, store } = await makeCal({ nowMs: NOW, deadlinesScript: "/opt/deadlines",
      feeds: () => ({ feeds: [{ name: "Classes", kind: "classes", url: "https://school.example.edu/SECRET/c.ics" }], problems: ['feeds.json: feed #2 has no name'] }) });
    store.saveFeed({ name: "Classes", source: "feed-classes", event_count: 4, last_ok_at: NOW });
    const res = await get("/api/calendar/status");
    const text = await res.text();
    expect(text).not.toContain("SECRET");
    const body = JSON.parse(text);
    expect(body.configured).toEqual({ feeds: [{ name: "Classes", kind: "classes" }], problems: ["feeds.json: feed #2 has no name"] });
    expect(body.feeds[0]).toMatchObject({ name: "Classes", source: "feed-classes", events: 4 });
    expect(body.deadlines).toEqual({ configured: true, last: null });
  });

  test("without a deadline script there is no deadline job", async () => {
    const { cal, scheduler } = await makeCal({ nowMs: NOW });
    cal.registerJobs();
    expect(scheduler.has("calendar.deadlines")).toBe(false);
    expect(scheduler.has("calendar.feeds")).toBe(true);
  });

  test("GET /api/jobs lists the scheduler's jobs", async () => {
    const { get, cal } = await makeCal({ nowMs: NOW, deadlinesScript: "/opt/deadlines" });
    cal.registerJobs();
    const { jobs } = await (await get("/api/jobs")).json();
    expect(jobs.map((j: any) => [j.name, j.every ?? j.cron ?? `after ${j.after}`, j.engine])).toEqual([
      ["calendar.feeds", "15m", "none"],
      ["calendar.deadlines", "30 5 * * *", "none"],
      ["calendar.deadline-reminders", "5m", "none"],
    ]);
    expect(jobs[1].tz).toBe("America/Chicago");
  });
});

describe("Apple Calendar export", () => {
  test("a valid read-only ICS feed behind the token", async () => {
    const { get, store, configDir } = await makeCal({ nowMs: NOW });
    seed(store);
    store.upsert("manual", { source: "manual", sourceUid: "m1", title: "Dinner, with a very long name that will need folding: Ünïcödé café ☕ and more words to pass 75 octets", kind: "event", start: NOW + 30 * H, end: NOW + 32 * H, location: "Home; kitchen", provenance: "Added by you" });
    const { webcal, https } = await (await get("/api/calendar/export")).json();
    expect(webcal).toMatch(/^webcal:\/\/argos\.example\.ts\.net\/cal\/[A-Za-z0-9_-]{43}\.ics$/);
    const path = new URL(https).pathname;

    // The token file is private and outside the repo.
    const tokenFile = join(configDir, "calendar-feed-token");
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
    expect(path).toContain(readFileSync(tokenFile, "utf8").trim());

    const res = await get(path);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/calendar; charset=utf-8");
    const text = await res.text();
    // RFC 5545: CRLF line ends, no line over 75 octets.
    expect(text.endsWith("\r\n")).toBe(true);
    expect(text.split("\r\n").every(l => new TextEncoder().encode(l).length <= 75)).toBe(true);
    expect(text.replace(/\r\n/g, "")).not.toContain("\n");
    // A real parser reads it back.
    const cal = new ICAL.Component(ICAL.parse(text));
    const events = cal.getAllSubcomponents("vevent").map(v => new ICAL.Event(v));
    const titles = events.map(e => e.summary);
    expect(titles).toContain("PHIL 101 Seminar");
    expect(titles).toContain("Due: Essay 1");
    expect(titles).toContain("Dinner, with a very long name that will need folding: Ünïcödé café ☕ and more words to pass 75 octets");
    expect(titles).not.toContain("Career fair (Interested?)"); // suggestions are off by default
    expect(new Set(events.map(e => e.uid)).size).toBe(events.length);
    const founders = events.find(e => e.summary === "Founders' Day")!;
    expect(founders.startDate.isDate).toBe(true);
    expect(events.find(e => e.summary === "PHIL 101 Seminar")!.location).toBe("Room 12");
    expect(events.find(e => e.summary === "Dinner, with a very long name that will need folding: Ünïcödé café ☕ and more words to pass 75 octets")!.location).toBe("Home; kitchen");

    const withSuggestions = await (await get(`${path}?suggested=1&deadlines=0`)).text();
    expect(withSuggestions).toContain("Career fair (Interested?)");
    expect(withSuggestions).not.toContain("Due: Essay 1");
  });

  test("a wrong token gets a plain 404; regenerating cuts off the old link", async () => {
    const { get, post } = await makeCal({ nowMs: NOW });
    const { https } = await (await get("/api/calendar/export")).json();
    const path = new URL(https).pathname;
    expect((await get(path)).status).toBe(200);
    const wrong = path.replace(/\/cal\/(.)/, (_, c) => `/cal/${c === "A" ? "B" : "A"}`);
    expect((await get(wrong)).status).toBe(404);
    expect((await get("/cal/short.ics")).status).toBe(404);
    const again = await (await post("/api/calendar/export/regenerate")).json();
    expect(again.https).not.toBe(https);
    expect((await get(path)).status).toBe(404);
    expect((await get(new URL(again.https).pathname)).status).toBe(200);
  });

  test("line folding never splits a character", () => {
    const line = "SUMMARY:" + "é".repeat(80);
    const folded = foldLine(line).split("\r\n");
    expect(folded.length).toBeGreaterThan(1);
    expect(folded.every(l => new TextEncoder().encode(l).length <= 75)).toBe(true);
    expect(folded.map((l, i) => (i ? l.slice(1) : l)).join("")).toBe(line);
  });
});
