import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { owner } from "../../src/owner";
import { at, cleanup, harness, type Harness } from "./helpers";
import { eventsResponse, publish, setPingMsForTests, subscriberCount } from "../../src/events";
import { logEngine } from "../../src/stats";
import { setWakeHook } from "../../src/threads";

let h: Harness;
beforeEach(() => { h = harness(); });
afterEach(cleanup);

async function readChunks(res: Response, n: number): Promise<string> {
  const r = res.body!.getReader();
  let out = "";
  for (let i = 0; i < n; i++) out += new TextDecoder().decode((await r.read()).value);
  r.releaseLock();
  return out;
}

describe("events", () => {
  test("SSE streams change events and pings", async () => {
    setPingMsForTests(30);
    const res = await h.app.handle(new Request("http://127.0.0.1/api/events"));
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(subscriberCount()).toBe(1);
    publish("tasks", 5);
    publish("board");
    expect(publish("nonsense")).toBe(false);
    const got = await readChunks(res, 4);
    expect(got).toContain('event: change\ndata: {"type":"tasks","id":5}');
    expect(got).toContain('data: {"type":"board","id":null}');
    await res.body!.cancel();
    expect(subscriberCount()).toBe(0);
    setPingMsForTests(10_000);
  });
  test("a ping comment arrives on its own", async () => {
    setPingMsForTests(20);
    const res = eventsResponse();
    const got = await readChunks(res, 3);
    expect(got).toContain(": ping");
    await res.body!.cancel();
    setPingMsForTests(10_000);
  });
  test("cross-site reads are refused", async () => {
    const res = await h.app.handle(new Request("http://127.0.0.1/api/events", { headers: { "sec-fetch-site": "cross-site" } }));
    expect(res.status).toBe(403);
  });
});

describe("tasks", () => {
  test("create, list, patch, done, undo, delete", async () => {
    const a = await h.call("POST", "/api/tasks", { title: "Read ch. 4", due_date: "2026-12-11", priority: "urgent", units_total: 40, unit: "pages", course: "HIST 115" });
    expect(a.status).toBe(201);
    expect(a.body).toMatchObject({ title: "Read ch. 4", status: "open", sector: "secretary", source: "owner", needs: [], units_total: 40, created_at: at("12:00") });
    await h.call("POST", "/api/tasks", { title: "Whenever thing", priority: "whenever" });
    await h.call("POST", "/api/tasks", { title: "Week thing", due_date: "2026-12-10" });
    const list = await h.call("GET", "/api/tasks");
    expect(list.body.tasks.map((t: any) => t.title)).toEqual(["Read ch. 4", "Week thing", "Whenever thing"]);
    expect((await h.call("GET", "/api/tasks?due_before=2026-12-10")).body.tasks).toHaveLength(1);
    expect((await h.call("GET", "/api/tasks?limit=1")).body.tasks).toHaveLength(1);
    const id = a.body.id;
    const p = await h.call("PATCH", `/api/tasks/${id}`, { units_done: 10, note: "start with the intro" });
    expect(p.body.units_done).toBe(10);
    h.clock.now += 1000;
    const d = await h.call("POST", `/api/tasks/${id}/done`);
    expect(d.body).toMatchObject({ status: "done", done_at: h.clock.now });
    expect((await h.call("GET", "/api/tasks?status=done")).body.tasks).toHaveLength(1);
    expect((await h.call("GET", "/api/tasks")).body.tasks).toHaveLength(2);
    const u = await h.call("POST", `/api/tasks/${id}/undo`);
    expect(u.body).toMatchObject({ status: "open", done_at: null });
    expect(u.body.units_done).toBe(10);
    expect((await h.call("DELETE", `/api/tasks/${id}`)).body.ok).toBe(true);
    expect((await h.call("PATCH", `/api/tasks/${id}`, { note: "x" })).status).toBe(404);
    expect((await h.call("POST", `/api/tasks/${id}/undo`)).body.title).toBe("Read ch. 4");
    expect((await h.call("GET", "/api/tasks?status=all")).body.tasks).toHaveLength(3);
    // undoing the creation removes it
    await h.call("POST", `/api/tasks/${id}/undo`); // reverts the patch
    expect((await h.call("POST", `/api/tasks/${id}/undo`)).body.deleted).toBe(true);
    expect((await h.call("POST", `/api/tasks/${id}/undo`)).status).toBe(404);
  });

  test("validates and caps every input", async () => {
    const bad = async (b: unknown, err?: string) => {
      const r = await h.call("POST", "/api/tasks", b);
      expect(r.status).toBe(400);
      if (err) expect(r.body.error).toBe(err);
    };
    await bad({}, "title_required");
    await bad({ title: "" }, "title_required");
    await bad({ title: "x", priority: "now" }, "bad_priority");
    await bad({ title: "x", due_date: "2026-02-30" }, "bad_due_date");
    await bad({ title: "x", due_time: "25:00" }, "bad_due_time");
    await bad({ title: "x", sector: "drop" }, "bad_sector");
    await bad({ title: "x", units_total: -1 }, "bad_units_total");
    await bad({ title: "x", est_min_low: 90, est_min_high: 30 }, "estimate_backwards");
    await bad({ title: "x", bogus: 1 }, "unknown_field: bogus");
    await bad({ title: "x", needs: ["teleport"] }, "unknown_need: teleport");
    await bad({ title: "x", window_start: "2026-12-20", window_end: "2026-12-10" }, "window_backwards");
    await bad({ title: "x", scheduled_start: 5 }, "bad_schedule");
    await bad({ title: "x", scheduled_start: 5, scheduled_end: 4 }, "bad_schedule");
    await bad({ title: "x", scheduled_start: 5, scheduled_end: 6, scheduled_by: "robot" }, "bad_scheduled_by");
    const long = await h.call("POST", "/api/tasks", { title: "x".repeat(500) });
    expect(long.body.title).toHaveLength(200);
    expect((await h.call("PATCH", "/api/tasks/abc", {})).status).toBe(400);
  });

  test("a task asked for 'later' comes back on its day", async () => {
    const t = await h.call("POST", "/api/tasks", { title: "Later one", status: "later", later_until: "2026-12-11" });
    expect((await h.call("GET", "/api/tasks")).body.tasks).toHaveLength(0);
    expect((await h.call("GET", "/api/tasks?status=later")).body.tasks).toHaveLength(1);
    h.clock.now = at("08:00", 11);
    const l = await h.call("GET", "/api/tasks");
    expect(l.body.tasks.map((x: any) => x.id)).toEqual([t.body.id]);
  });

  test("flexible tasks: window, duration, needs, planner placement, the owner's move", async () => {
    const t = await h.call("POST", "/api/tasks", { title: "Haircut", window_start: "2026-12-09", window_end: "2026-12-23", duration_min: 45, needs: ["out", "daylight", "out"] });
    expect(t.body).toMatchObject({ window_start: "2026-12-09", window_end: "2026-12-23", duration_min: 45, needs: ["out", "daylight"], scheduled_start: null });
    await h.call("POST", "/api/tasks", { title: "Fixed", due_date: "2026-12-10", due_time: "09:00", window_start: "2026-12-10" });
    await h.call("POST", "/api/tasks", { title: "Plain" });
    const fx = await h.call("GET", "/api/tasks?flexible=1");
    expect(fx.body.tasks.map((x: any) => x.title)).toEqual(["Haircut"]);
    const s = at("15:00", 12), e = at("15:45", 12);
    const planned = await h.call("PATCH", `/api/tasks/${t.body.id}`, { scheduled_start: s, scheduled_end: e, scheduled_by: "planner" });
    expect(planned.body).toMatchObject({ scheduled_start: s, scheduled_end: e, scheduled_by: "planner" });
    const moved = await h.call("PATCH", `/api/tasks/${t.body.id}`, { scheduled_start: s + 3_600_000, scheduled_end: e + 3_600_000 });
    expect(moved.body.scheduled_by).toBe("owner");
    const cleared = await h.call("PATCH", `/api/tasks/${t.body.id}`, { scheduled_start: null, scheduled_end: null });
    expect(cleared.body).toMatchObject({ scheduled_start: null, scheduled_end: null, scheduled_by: null });
    // one end of a window alone is copied to the other
    const one = await h.call("POST", "/api/tasks", { title: "By the 20th", window_end: "2026-12-20" });
    expect(one.body.window_start).toBe("2026-12-20");
    expect((await h.call("PATCH", `/api/tasks/${t.body.id}`, { needs: "home" })).status).toBe(400);
    expect((await h.call("GET", "/api/tasks?flexible=maybe")).status).toBe(400);
  });

  test("publishes tasks events and indexes for search", async () => {
    const res = eventsResponse();
    const t = await h.call("POST", "/api/tasks", { title: "Pick up the telescope" });
    const got = await readChunks(res, 2);
    expect(got).toContain(`"type":"tasks","id":${t.body.id}`);
    await res.body!.cancel();
    const s = await h.call("GET", "/api/search?q=telesc");
    expect(s.body.results[0]).toMatchObject({ kind: "task", title: "Pick up the telescope" });
  });
});

describe("threads", () => {
  test("messages, unread, read, paging, wake hook", async () => {
    const woke: string[] = [];
    setWakeHook((thread, m) => { woke.push(`${thread}:${m.text}`); });
    const a = await h.call("POST", "/api/threads/secretary/messages", { text: "hello there", via: "typed" });
    expect(a.status).toBe(201);
    expect(a.body).toMatchObject({ thread: "secretary", role: "owner", author: "The owner", via: "typed", kind: "text", meta: null });
    await h.call("POST", "/api/threads/secretary/messages", { text: "spoken", via: "voice" }); // voice: Gemma already answered
    await h.call("POST", "/api/threads/secretary/messages", { text: "explicit no", wake: false });
    await h.call("POST", "/api/threads/secretary/messages", { text: "I did it", role: "agent", engine: "nuc", kind: "status" });
    await h.call("POST", "/api/threads/builder:recipes:Tests/messages", { text: "question?", role: "agent", author: "Tests", kind: "question", meta: { options: ["a", "b"] } });
    expect(woke).toEqual(["secretary:hello there"]);
    const list = await h.call("GET", "/api/threads");
    const sec = list.body.threads.find((t: any) => t.thread === "secretary");
    expect(sec).toMatchObject({ title: "Secretary", unread: 1, preview: "I did it" });
    expect(list.body.threads.find((t: any) => t.thread === "study")).toMatchObject({ unread: 0, last: null });
    const b = list.body.threads.find((t: any) => t.thread === "builder:recipes:Tests");
    expect(b).toMatchObject({ title: "recipes · Tests", unread: 1 });
    await h.call("POST", "/api/threads/secretary/read");
    expect((await h.call("GET", "/api/threads")).body.threads.find((t: any) => t.thread === "secretary").unread).toBe(0);
    const msgs = await h.call("GET", "/api/threads/secretary/messages?limit=2");
    expect(msgs.body.messages.map((m: any) => m.text)).toEqual(["explicit no", "I did it"]);
    const older = await h.call("GET", `/api/threads/secretary/messages?limit=10&before=${msgs.body.messages[0].id}`);
    expect(older.body.messages.map((m: any) => m.text)).toEqual(["hello there", "spoken"]);
    expect((await h.call("GET", "/api/threads/builder:recipes:Tests/messages")).body.messages[0].meta).toEqual({ options: ["a", "b"] });
  });
  test("validates", async () => {
    const post = (t: string, b: unknown) => h.call("POST", `/api/threads/${t}/messages`, b);
    expect((await post("nope", { text: "x" })).body.error).toBe("bad_thread");
    expect((await post("secretary", { text: "" })).body.error).toBe("text_required");
    expect((await post("secretary", { text: "x", via: "telepathy" })).body.error).toBe("bad_via");
    expect((await post("secretary", { text: "x", role: "god" })).body.error).toBe("bad_role");
    expect((await post("secretary", { text: "x", kind: "song" })).body.error).toBe("bad_kind");
    expect((await post("secretary", { text: "x", wake: "yes" })).body.error).toBe("bad_wake");
    expect((await post("secretary", { text: "x", meta: "str" })).body.error).toBe("bad_meta");
    expect((await h.call("GET", "/api/threads/nope/messages")).status).toBe(400);
    expect((await h.call("GET", "/api/threads/secretary/messages?limit=999")).status).toBe(400);
    expect((await post("secretary", { text: "y".repeat(7000) })).body.text).toHaveLength(6000);
  });
  test("a broken wake hook doesn't break the save", async () => {
    setWakeHook(() => { throw new Error("boom"); });
    expect((await h.call("POST", "/api/threads/study/messages", { text: "hi" })).status).toBe(201);
    setWakeHook(async () => { throw new Error("async boom"); });
    expect((await h.call("POST", "/api/threads/study/messages", { text: "hi again" })).status).toBe(201);
  });
});

describe("app settings", () => {
  test("defaults, patch, validation, events", async () => {
    const g = await h.call("GET", "/api/settings/app");
    expect(g.body).toMatchObject({ user_name: "", user_about: "", setup_done: false, claude_paused: false, plan_daily_cap_min: 240, typical_week: [] });
    // First-run setup: a name finishes it; "about" is optional and multi-line.
    const named = await h.call("PATCH", "/api/settings/app", { user_name: "Sam", user_about: "I teach piano.\nMornings are busy." });
    expect(named.body).toMatchObject({ user_name: "Sam", user_about: "I teach piano.\nMornings are busy.", setup_done: true });
    expect(owner()).toEqual({ name: "Sam", about: "I teach piano.\nMornings are busy." });
    expect(g.body.sectors.map((s: any) => s.id)).toEqual(["secretary", "study", "builder"]);
    expect(g.body.places.map((p: any) => p.id)).toEqual(["home", "campus", "out"]);
    expect(typeof g.body.box_name).toBe("string");
    const p = await h.call("PATCH", "/api/settings/app", { claude_paused: true, claude_daily_runs: 5, plan_daily_cap_min: 180, sectors: [{ id: "study", enabled: false }], box_name: g.body.box_name });
    expect(p.body).toMatchObject({ claude_paused: true, plan_daily_cap_min: 180 });
    expect(p.body.claude_daily_runs).toBeUndefined();   // the cap is gone; an old page sending it is ignored
    expect(p.body.sectors.find((s: any) => s.id === "study").enabled).toBe(false);
    expect((await h.call("GET", "/api/settings/app")).body.claude_paused).toBe(true);
    const bad = (b: unknown) => h.call("PATCH", "/api/settings/app", b).then(r => r.status);
    expect(await bad({ claude_paused: "yes" })).toBe(400);
    expect(await bad({ plan_daily_cap_min: 99999 })).toBe(400);
    expect(await bad({ box_name: "Other" })).toBe(400);
    expect(await bad({ nonsense: 1 })).toBe(400);
    expect(await bad({ sectors: [{ id: "nope", enabled: true }] })).toBe(400);
    expect(await bad({ user_name: "" })).toBe(400);
  });
  test("places and the typical week", async () => {
    const ok = await h.call("PATCH", "/api/settings/app", { typical_week: [{ days: [1, 3, 3, 5], start: "09:00", end: "15:00", place: "campus" }] });
    expect(ok.body.typical_week).toEqual([{ days: [1, 3, 5], start: "09:00", end: "15:00", place: "campus" }]);
    const bad = (b: unknown) => h.call("PATCH", "/api/settings/app", b).then(r => r.body.error);
    expect(await bad({ typical_week: [{ days: [7], start: "09:00", end: "10:00", place: "home" }] })).toBe("bad_rule_days");
    expect(await bad({ typical_week: [{ days: [1], start: "10:00", end: "09:00", place: "home" }] })).toBe("bad_rule_time");
    expect(await bad({ typical_week: [{ days: [1], start: "09:00", end: "10:00", place: "moon" }] })).toBe("bad_rule_place");
    expect(await bad({ places: [] })).toBe("bad_places");
    expect(await bad({ places: [{ id: "unknown", name: "x" }] })).toBe("bad_place_id");
    // removing a place a rule uses is refused
    expect(await bad({ places: [{ id: "home", name: "Home" }] })).toBe("bad_rule_place");
    const r = await h.call("PATCH", "/api/settings/app", { places: [{ id: "home", name: "Home" }, { id: "gym", name: "Gym" }, { id: "campus", name: "Campus" }] });
    expect(r.body.places).toHaveLength(3);
  });
});

describe("whereabouts", () => {
  const ev = (h: Harness, o: { title: string; start: number; end: number; kind?: string; location?: string | null; status?: string }) =>
    h.db.query(`INSERT INTO cal_events (source, source_uid, feed, title, start, "end", all_day, location, kind, status, provenance, created_at, updated_at)
      VALUES ('manual', $uid, 'f', $title, $start, $end, 0, $location, $kind, $status, 'test', 0, 0)`)
      .run({ uid: o.title, title: o.title, start: o.start, end: o.end, location: o.location ?? null, kind: o.kind ?? "event", status: o.status ?? "confirmed" });
  beforeEach(async () => {
    const { migrate } = await import("../../src/calendar/store");
    migrate(h.db);
  });

  test("calendar first, then the typical week, then unknown", async () => {
    await h.call("PATCH", "/api/settings/app", { typical_week: [{ days: [3], start: "08:00", end: "12:00", place: "home" }] });
    ev(h, { title: "HIST 115", kind: "class", start: at("10:00"), end: at("11:15") });
    ev(h, { title: "Dentist", start: at("14:00"), end: at("15:00"), location: "Main St Dental" });
    ev(h, { title: "Zoom call", start: at("16:00"), end: at("17:00"), location: "https://zoom.us/j/1" });
    ev(h, { title: "Cancelled", start: at("18:00"), end: at("19:00"), location: "Somewhere", status: "cancelled" });
    const r = await h.call("GET", "/api/whereabouts?from=2026-12-09&to=2026-12-09");
    expect(r.status).toBe(200);
    const segs = r.body.segments as { start: number; end: number; place: string; why: string }[];
    // covers the day with no gaps or overlaps
    expect(segs[0]!.start).toBe(at("00:00"));
    expect(segs[segs.length - 1]!.end).toBe(at("00:00", 10));
    for (let i = 1; i < segs.length; i++) expect(segs[i]!.start).toBe(segs[i - 1]!.end);
    const at_ = (t: number) => segs.find(s => s.start <= t && t < s.end)!;
    expect(at_(at("09:00"))).toMatchObject({ place: "home", why: "Your typical week" });
    expect(at_(at("09:50"))).toMatchObject({ place: "out", why: "Travel to HIST 115" });
    expect(at_(at("10:30"))).toMatchObject({ place: "campus", why: "Class: HIST 115" });
    expect(at_(at("11:30"))).toMatchObject({ place: "out", why: "Travel from HIST 115" });
    expect(at_(at("11:50"))).toMatchObject({ place: "home" });
    expect(at_(at("13:00"))).toMatchObject({ place: "unknown" });
    expect(at_(at("14:30"))).toMatchObject({ place: "out", why: "Dentist at Main St Dental" });
    expect(at_(at("16:30")).place).toBe("unknown"); // online: says nothing
    expect(at_(at("18:30")).place).toBe("unknown"); // cancelled
  });
  test("an optional event counts only once he said going", async () => {
    ev(h, { title: "Mixer", start: at("19:00"), end: at("20:00"), location: "Student Center" });
    h.db.exec("UPDATE cal_events SET optional = 1");
    const q = () => h.call("GET", `/api/whereabouts?from=${at("18:00")}&to=${at("21:00")}`).then(r => r.body.segments as { place: string }[]);
    expect((await q()).every(s => s.place === "unknown")).toBe(true);
    h.db.exec("INSERT INTO cal_answers (source, source_uid, answer, set_by, set_at) VALUES ('manual', 'Mixer', 'going', 'owner', 0)");
    expect((await q()).some(s => s.place === "campus")).toBe(true);
  });
  test("checks the range, and works with no calendar tables", async () => {
    expect((await h.call("GET", "/api/whereabouts?from=junk")).status).toBe(400);
    expect((await h.call("GET", "/api/whereabouts?from=2026-12-09&to=2027-03-09")).status).toBe(400);
    const d = await h.call("GET", "/api/whereabouts");
    expect(d.body.segments).toEqual([{ start: at("00:00"), end: at("00:00", 11), place: "unknown", why: "Nothing says where you will be" }]);
  });
});

describe("engine_log and stats", () => {
  test("logs, counts by sector and engine, validates days", async () => {
    logEngine("secretary", "nuc", "mail triage");
    logEngine("secretary", "nuc", "mail triage");
    logEngine("study", "claude", "plan");
    logEngine("Builder", "nuc", "x".repeat(500));
    logEngine("study", "gpt" as never, "ignored");
    h.clock.now += 3 * 86_400_000;
    logEngine("study", "claude", "later");
    const s = await h.call("GET", "/api/stats/engines?days=7");
    expect(s.body.total).toEqual({ nuc: 3, claude: 2 });
    expect(s.body.sectors).toEqual({ builder: { nuc: 1, claude: 0 }, secretary: { nuc: 2, claude: 0 }, study: { nuc: 0, claude: 2 } });
    const s2 = await h.call("GET", "/api/stats/engines?days=1");
    expect(s2.body.total).toEqual({ nuc: 0, claude: 1 });
    expect((await h.call("GET", "/api/stats/engines?days=0")).status).toBe(400);
    expect((await h.db.query("SELECT length(what) AS n FROM engine_log WHERE sector='builder'").get() as any).n).toBe(200);
  });
});
