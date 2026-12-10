import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { at, cleanup, harness, type Harness } from "./helpers";
import { Subscriptions } from "../../src/db";
import { initNotify, resetNotifyForTests } from "../../src/notify";
import { generateVapidKeys, loadVapid } from "../../src/push/vapid";
import { newReceiver } from "../receiver";
import { migrate } from "../../src/calendar/store";
import { createMailTables } from "../../src/mail/store";
import { Scheduler } from "../../src/jobs/index";
import { setRunWaitForTests } from "../../src/briefs";

let h: Harness;
beforeEach(() => { h = harness(); });
afterEach(() => { cleanup(); resetNotifyForTests(); });

async function withNotify(h: Harness) {
  const store = new Subscriptions(h.db);
  const rec = await newReceiver();
  store.upsert({ endpoint: "https://web.push.apple.com/QAbc", p256dh: rec.p256dh, auth: rec.auth, label: "iPhone", userLogin: null });
  const pushes: number[] = [];
  initNotify(h.db, {
    push: { store, vapid: await loadVapid(await generateVapidKeys(), "https://argos.example.ts.net"), fetcher: async () => { pushes.push(1); return new Response(null, { status: 201 }); } },
    now: () => h.clock.now, log: () => {}, every: () => {}, timeZone: "America/Chicago",
  });
  return pushes;
}
const notifyLog = (h: Harness) => h.db.query("SELECT kind, status, title, body, url FROM notify_log ORDER BY id").all() as any[];

describe("board", () => {
  test("create, filter, patch, comment", async () => {
    const a = await h.call("POST", "/api/board", { from_sector: "study", to_sector: "secretary", title: "Put a study block on Tuesday", body: "4:00 to 4:45" });
    expect(a.status).toBe(201);
    expect(a.body).toMatchObject({ status: "new", from_sector: "study", to_sector: "secretary", comments: [], project: null });
    await h.call("POST", "/api/board", { from_sector: "secretary", to_sector: "builder", title: "Fix the test", project: "recipes" });
    expect((await h.call("GET", "/api/board?to=builder")).body.items).toHaveLength(1);
    expect((await h.call("GET", "/api/board?status=new")).body.items).toHaveLength(2);
    const p = await h.call("PATCH", `/api/board/${a.body.id}`, { status: "working" });
    expect(p.body.status).toBe("working");
    const c = await h.call("POST", `/api/board/${a.body.id}/comments`, { text: "On it", author: "Secretary" });
    expect(c.status).toBe(201);
    expect(c.body.comments).toMatchObject([{ author: "Secretary", text: "On it" }]);
    expect((await h.call("GET", `/api/board/${a.body.id}`)).body.comments).toHaveLength(1);
  });
  test("validates", async () => {
    const post = (b: unknown) => h.call("POST", "/api/board", b);
    expect((await post({ to_sector: "study", title: "x" })).body.error).toBe("bad_from_sector");
    expect((await post({ from_sector: "study", to_sector: "mars", title: "x" })).body.error).toBe("bad_to_sector");
    expect((await post({ from_sector: "study", to_sector: "builder" })).body.error).toBe("title_required");
    expect((await post({ from_sector: "study", to_sector: "builder", title: "x", status: "meh" })).body.error).toBe("bad_status");
    expect((await post({ from_sector: "study", to_sector: "builder", title: "x", project: "a b/c" })).body.error).toBe("bad_project");
    expect((await h.call("PATCH", "/api/board/999", { status: "done" })).status).toBe(404);
    expect((await h.call("POST", "/api/board/999/comments", { text: "x" })).status).toBe(404);
    const i = await post({ from_sector: "study", to_sector: "builder", title: "x" });
    expect((await h.call("POST", `/api/board/${i.body.id}/comments`, { text: "" })).body.error).toBe("text_required");
  });
  test("waiting_owner notifies once, through notify (quiet hours and toggles apply)", async () => {
    const pushes = await withNotify(h);
    const i = await h.call("POST", "/api/board", { from_sector: "secretary", to_sector: "study", title: "Which exam to prep first?" });
    expect(pushes).toHaveLength(0);
    await h.call("PATCH", `/api/board/${i.body.id}`, { status: "waiting_owner" });
    await Bun.sleep(30);
    expect(pushes).toHaveLength(1);
    expect(notifyLog(h)[0]).toMatchObject({ kind: "agent-waiting", status: "sent", title: "Study", body: "Study is waiting on you: Which exam to prep first?", url: "/#/study" });
    await h.call("PATCH", `/api/board/${i.body.id}`, { status: "waiting_owner", body: "again" }); // not a new transition
    await Bun.sleep(30);
    expect(notifyLog(h)).toHaveLength(1);
    // quiet hours: held
    h.clock.now = at("23:30");
    await h.call("POST", "/api/board", { from_sector: "study", to_sector: "builder", title: "Ship it?", project: "recipes", status: "waiting_owner" });
    await Bun.sleep(30);
    expect(notifyLog(h)[1]).toMatchObject({ status: "held", url: "/#/builder/recipes" });
    expect(pushes).toHaveLength(1);
  });
  test("a switched-off kind is logged, not sent; and no notify module is not an error", async () => {
    const pushes = await withNotify(h);
    const { updateSettings } = await import("../../src/notify");
    updateSettings({ kinds: { "agent-waiting": false } });
    await h.call("POST", "/api/board", { from_sector: "secretary", to_sector: "study", title: "q", status: "waiting_owner" });
    await Bun.sleep(30);
    expect(pushes).toHaveLength(0);
    expect(notifyLog(h)[0].status).toBe("off");
    resetNotifyForTests();
    const r = await h.call("POST", "/api/board", { from_sector: "secretary", to_sector: "study", title: "q2", status: "waiting_owner" });
    expect(r.status).toBe(201);
  });
});

describe("tiles", () => {
  const tile = (extra: Record<string, unknown> = {}) => ({ place: "today", kind: "note", title: "Remember", data: { text: "Bring the charger" }, ...extra });
  test("add, list by place, remove, undo", async () => {
    const a = await h.call("POST", "/api/tiles", tile());
    expect(a.status).toBe(201);
    expect(a.body).toMatchObject({ place: "today", kind: "note", lifetime: "today", added_by: "owner", proposed: 0, expires: "2026-12-09", removed_at: null });
    await h.call("POST", "/api/tiles", tile({ place: "course:HIST 115", kind: "progress", title: "Reading", data: { done: 20, total: 40, unit: "pages" } }));
    expect((await h.call("GET", "/api/tiles?place=today")).body.tiles).toHaveLength(1);
    expect((await h.call("GET", "/api/tiles")).body.tiles).toHaveLength(2);
    expect((await h.call("POST", `/api/tiles/${a.body.id}/remove`)).body.ok).toBe(true);
    expect((await h.call("GET", "/api/tiles?place=today")).body.tiles).toHaveLength(0);
    const u = await h.call("POST", "/api/tiles/undo");
    expect(u.body).toMatchObject({ ok: true, undone: "remove" });
    expect((await h.call("GET", "/api/tiles?place=today")).body.tiles).toHaveLength(1);
    // undo again steps back: the second tile's add
    await h.call("POST", "/api/tiles/undo");
    expect((await h.call("GET", "/api/tiles")).body.tiles).toHaveLength(1);
    await h.call("POST", "/api/tiles/undo");
    expect((await h.call("GET", "/api/tiles")).body.tiles).toHaveLength(0);
    expect((await h.call("POST", "/api/tiles/undo")).status).toBe(404);
  });
  test("every kind of the catalog accepts its shape and refuses others", async () => {
    const good: Record<string, unknown> = {
      checklist: { items: [{ text: "a", done: true }, { text: "b" }] },
      progress: { done: 3, total: 10, unit: "problems" },
      reading: { title: "Ch. 4", range: "pp. 40–65 today", done: 40, total: 120, unit: "pages", est_min_low: 60, est_min_high: 80 },
      countdown: { label: "Midterm", at: at("09:00", 14) },
      focus: { task: "Essay", from: "16:00", to: "17:15", opens: "study" },
      timer: { label: "Read", mode: "down", seconds: 1500 },
      note: { text: "hello" },
      list: { rows: [{ label: "Mon", value: "2 h" }] },
      quick_ask: { label: "Ask Study", thread: "study", question: "What is on Friday?" },
      chart: { style: "bars", values: [1, 2, 3], labels: ["M", "T", "W"] },
    };
    for (const [kind, data] of Object.entries(good)) {
      const r = await h.call("POST", "/api/tiles", tile({ kind, data }));
      expect([kind, r.status, r.body.error]).toEqual([kind, 201, undefined]);
    }
    expect((await h.call("POST", "/api/tiles", tile({ kind: "countdown", data: { label: "x", at: "2026-12-20" } }))).status).toBe(201);
    const bad: [string, unknown][] = [
      ["checklist", { items: [] }], ["checklist", { items: Array.from({ length: 9 }, () => ({ text: "x" })) }], ["checklist", { items: [{ text: "x", extra: 1 }] }],
      ["progress", { done: -1, total: 5 }], ["progress", { done: 1, total: 0 }], ["reading", { title: "x", est_min_low: 90, est_min_high: 60 }],
      ["countdown", { label: "x", at: "soon" }], ["focus", { task: "x", from: "17:00", to: "16:00" }], ["timer", { label: "x", mode: "down" }],
      ["note", { text: "x".repeat(301) }], ["list", { rows: Array.from({ length: 7 }, () => ({ label: "a", value: "b" })) }],
      ["quick_ask", { label: "x", thread: "nowhere", question: "q" }], ["chart", { style: "pie", values: [1] }], ["chart", { style: "bars", values: [1, 2], labels: ["a"] }],
      ["note", "text"], ["note", null], ["note", { text: "ok", script: "<script>" }],
    ];
    for (const [kind, data] of bad) expect([kind, JSON.stringify(data).slice(0, 40), (await h.call("POST", "/api/tiles", tile({ kind, data }))).status]).toEqual([kind, JSON.stringify(data).slice(0, 40), 400]);
    expect((await h.call("POST", "/api/tiles", tile({ kind: "banner" }))).body.error).toBe("unknown_kind");
  });
  test("validates place, lifetime, title and extras", async () => {
    const e = async (extra: Record<string, unknown>) => (await h.call("POST", "/api/tiles", tile(extra))).body.error;
    expect(await e({ place: "nowhere" })).toBe("bad_place");
    expect(await e({ place: "sector:drop2" })).toBe("bad_place");
    expect(await e({ title: "" })).toBe("title_required");
    expect(await e({ lifetime: "forever" })).toBe("bad_lifetime");
    expect(await e({ lifetime: "until" })).toBe("until_date_required");
    expect(await e({ lifetime: "until", until_date: "2026-12-01" })).toBe("until_date_in_the_past");
    expect(await e({ lifetime: "permanent", until_date: "2026-12-20" })).toBe("until_date_only_for_until");
    expect(await e({ proposed: "maybe" })).toBe("bad_proposed");
    expect(await e({ nope: 1 })).toBe("unknown_field: nope");
    expect((await h.call("GET", "/api/tiles?place=junk")).status).toBe(400);
  });
  test("lifetimes: today drops at midnight, until a date drops after it, permanent stays", async () => {
    const t1 = await h.call("POST", "/api/tiles", tile({ title: "today" }));
    const t2 = await h.call("POST", "/api/tiles", tile({ title: "until", lifetime: "until", until_date: "2026-12-11" }));
    const t3 = await h.call("POST", "/api/tiles", tile({ title: "forever", lifetime: "permanent" }));
    expect(t2.body.expires).toBe("2026-12-11");
    h.clock.now = at("23:59");
    expect((await h.call("GET", "/api/tiles")).body.tiles).toHaveLength(3);
    h.clock.now = at("00:00", 10);
    expect((await h.call("GET", "/api/tiles")).body.tiles.map((t: any) => t.title)).toEqual(["until", "forever"]);
    h.clock.now = at("12:00", 11);
    expect((await h.call("GET", "/api/tiles")).body.tiles).toHaveLength(2);
    h.clock.now = at("00:00", 12);
    expect((await h.call("GET", "/api/tiles")).body.tiles.map((t: any) => t.title)).toEqual(["forever"]);
    expect(t1.body.id && t3.body.id).toBeTruthy();
    const reason = (h.db.query("SELECT removed_reason FROM ui_tiles WHERE id = $id").get({ id: t1.body.id }) as any).removed_reason;
    expect(reason).toBe("expired");
  });
  test("proposed tiles: Keep, Just today, No; undo restores the proposal", async () => {
    const p = await h.call("POST", "/api/tiles", tile({ added_by: "study", proposed: true, title: "Focus" }));
    expect(p.body).toMatchObject({ proposed: 1, added_by: "study" });
    const k = await h.call("POST", `/api/tiles/${p.body.id}/keep`, { lifetime: "permanent" });
    expect(k.body).toMatchObject({ proposed: 0, lifetime: "permanent", expires: null });
    const u = await h.call("POST", "/api/tiles/undo");
    expect(u.body.undone).toBe("keep");
    expect(u.body.tile).toMatchObject({ proposed: 1, lifetime: "today" });
    const n = await h.call("POST", `/api/tiles/${p.body.id}/remove`);
    expect(n.body.ok).toBe(true);
    expect((await h.call("POST", `/api/tiles/${p.body.id}/keep`, { lifetime: "today" })).status).toBe(404);
    expect((await h.call("POST", `/api/tiles/${p.body.id}/keep`, { lifetime: "until" })).status).toBe(404);
  });
  test("a day's cap per place", async () => {
    for (let i = 0; i < 30; i++) await h.call("POST", "/api/tiles", tile());
    expect((await h.call("POST", "/api/tiles", tile())).body.error).toBe("too_many_tiles_here");
    expect((await h.call("POST", "/api/tiles", tile({ place: "sector:study" }))).status).toBe(201);
  });
  test("the midnight job is registered on the scheduler", async () => {
    const sched = new Scheduler({ now: () => h.clock.now });
    cleanup();
    const j = harness({ jobs: true, scheduler: sched });
    expect(sched.has("core.tiles-expire")).toBe(true);
    expect(sched.has("core.brief-morning") && sched.has("core.brief-evening")).toBe(true);
    void j;
  });
});

describe("search", () => {
  test("one ranked list across messages, briefs, board, tasks and mail", async () => {
    createMailTables(h.db);
    await h.call("POST", "/api/threads/study/messages", { text: "Can we go over the thermodynamics homework?" });
    await h.call("POST", "/api/threads/builder:recipes:Tests/messages", { text: "Flaky thermodynamics test in Safari", role: "agent", author: "Tests" });
    await h.call("POST", "/api/board", { from_sector: "study", to_sector: "secretary", title: "Block time for thermodynamics", body: "Tuesday" });
    await h.call("POST", "/api/tasks", { title: "Thermodynamics problem set 3" });
    h.db.query(`INSERT INTO mail_items (id, message_id, account, thread_key, subject, from_name, from_addr, received_at, created_at, snippet) VALUES (1, '<m1>', 'a', 'k', 'Thermodynamics exam moved', 'Prof Hale', 'h@x.edu', 5, 5, 'The exam is now Friday')`).run();
    h.db.query("INSERT INTO mail_fts (rowid, subject, people, summary, snippet) VALUES (1, 'Thermodynamics exam moved', 'Prof Hale', '', 'The exam is now Friday')").run();
    await h.call("POST", "/api/tasks", { title: "Unrelated" });
    const r = await h.call("GET", "/api/search?q=thermodynam");
    const kinds = r.body.results.map((x: any) => x.kind).sort();
    expect(kinds).toEqual(["board", "mail", "message", "message", "task"]);
    for (const x of r.body.results) {
      expect(typeof x.id).toBe("string");
      expect(x.snippet).toContain("«");
      expect(x.link).toMatch(/^#\//);
    }
    expect(r.body.results.find((x: any) => x.link === "#/builder/recipes/Tests").id).toBe("2");
    const byKind = Object.fromEntries(r.body.results.map((x: any) => [x.kind + (x.link.includes("builder") ? "-b" : ""), x.link]));
    expect(byKind["mail"]).toBe("#/secretary/mail/1");
    expect(byKind["message-b"]).toBe("#/builder/recipes/Tests");
    expect(byKind["message"]).toBe("#/study/thread");
    expect(byKind["board"]).toBe("#/secretary/board/1");
    expect((await h.call("GET", "/api/search?q=thermodynam&kinds=mail,task")).body.results.map((x: any) => x.kind).sort()).toEqual(["mail", "task"]);
    expect((await h.call("GET", "/api/search?q=thermodynam&kinds=messages")).body.results).toHaveLength(2);
    expect((await h.call("GET", "/api/search?q=thermodynam&kinds=weather")).status).toBe(400);
    expect((await h.call("GET", "/api/search?q=")).body.results).toEqual([]);
    expect((await h.call("GET", '/api/search?q="*%20OR%20(')).body.results).toEqual([]);
    expect((await h.call("GET", "/api/search?q=nomatchatall")).body.results).toEqual([]);
    expect((await h.call("GET", "/api/search?q=thermo&limit=1")).body.results).toHaveLength(1);
  });
  test("edits and deletions stay in step", async () => {
    const t = await h.call("POST", "/api/tasks", { title: "Alpha beta" });
    await h.call("PATCH", `/api/tasks/${t.body.id}`, { title: "Gamma delta" });
    expect((await h.call("GET", "/api/search?q=alpha")).body.results).toHaveLength(0);
    expect((await h.call("GET", "/api/search?q=gamma")).body.results).toHaveLength(1);
    await h.call("DELETE", `/api/tasks/${t.body.id}`);
    expect((await h.call("GET", "/api/search?q=gamma")).body.results).toHaveLength(0);
    const b = await h.call("POST", "/api/board", { from_sector: "study", to_sector: "builder", title: "Epsilon" });
    await h.call("POST", `/api/board/${b.body.id}/comments`, { text: "zeta in a comment" });
    expect((await h.call("GET", "/api/search?q=zeta")).body.results[0].kind).toBe("board");
  });
});

describe("briefs", () => {
  const fakeChat = (calls: string[] = []) => async (req: { system: string; user: string }) => {
    calls.push(req.user);
    return JSON.stringify({ bluf: "A normal day, with the essay due first.", spoken: "A normal day, with the essay due first. You have a class at ten and then free time until six." });
  };
  function seed(h: Harness) {
    migrate(h.db);
    createMailTables(h.db);
    const ins = (e: { uid: string; title: string; start: number; end: number; kind?: string; course?: string; location?: string }) =>
      h.db.query(`INSERT INTO cal_events (source, source_uid, feed, title, start, "end", all_day, kind, status, provenance, course, location, created_at, updated_at)
        VALUES ('manual', $uid, 'f', $title, $start, $end, 0, $kind, 'confirmed', 't', $course, $location, 0, 0)`)
        .run({ uid: e.uid, title: e.title, start: e.start, end: e.end, kind: e.kind ?? "class", course: e.course ?? null, location: e.location ?? null });
    ins({ uid: "c1", title: "HIST 115", start: at("10:00"), end: at("11:15"), course: "HIST 115" });
    ins({ uid: "d1", title: "Essay 2 due", start: at("23:59"), end: at("23:59"), kind: "deadline", course: "ENGL 101" });
    ins({ uid: "c2", title: "Tomorrow seminar", start: at("14:00", 10), end: at("15:00", 10) });
  }
  async function tasks(h: Harness) {
    await h.call("POST", "/api/tasks", { title: "Finish essay 2", due_date: "2026-12-09", priority: "urgent", est_min_low: 60, est_min_high: 90, units_total: 5, units_done: 2, unit: "pages" });
    await h.call("POST", "/api/tasks", { title: "Read chapter 4", due_date: "2026-12-11", course: "HIST 115", duration_min: 45 });
    await h.call("POST", "/api/tasks", { title: "Someday", priority: "whenever" });
  }

  test("evening brief: FYI mail goes to Notes; a mail he has since answered drops out of Needs you when the brief is read", async () => {
    cleanup();
    const h2 = harness({ chat: fakeChat() });
    seed(h2);
    const now = h2.clock.now;
    const ins = (o: { mid: string; from: string; subject: string; cat: string | null; pri: string; reply: number; summary: string }) =>
      (h2.db.query(`INSERT INTO mail_items (message_id, account, thread_key, from_name, from_addr, subject, received_at, created_at, triage_status, priority, category, needs_reply, summary)
        VALUES ($mid, 'gmail', $mid, $from, 'a@b.example', $subject, $r, $r, 'done', $pri, $cat, $reply, $summary) RETURNING id`)
        .get({ mid: o.mid, from: o.from, subject: o.subject, r: now - 3_600_000, pri: o.pri, cat: o.cat, reply: o.reply, summary: o.summary }) as { id: number }).id;
    const cal = ins({ mid: "<1>", from: "Jordan Reyes", subject: "Garden bench", cat: "personal", pri: "high", reply: 1, summary: "Jordan wants your Venmo" });
    ins({ mid: "<2>", from: "Venmo", subject: "Jordan Reyes paid you $20.00", cat: "fyi", pri: "normal", reply: 0, summary: "Jordan Reyes paid you $20.00" });
    ins({ mid: "<3>", from: "Shop", subject: "50% off", cat: "promotion", pri: "low", reply: 0, summary: "A sale" });
    const r = await h2.call("POST", "/api/briefs/run", { kind: "evening" });
    expect(r.status).toBe(201);
    expect(r.body.sections.map((s: any) => s.id)).toEqual(["bottom_line", "needs_you", "tomorrow", "notes"]);
    expect(r.body.sections[3].items.map((i: any) => i.text)).toEqual(["Jordan Reyes paid you $20.00"]);
    expect(r.body.sections[1].items.map((i: any) => i.text)).toEqual(["Jordan Reyes: Garden bench"]);
    // He answers by email later: the stored brief no longer lists it.
    h2.db.query("UPDATE mail_items SET done_at = 1, done_by = 'replied' WHERE id = $id").run({ id: cal });
    const again = (await h2.call("GET", `/api/briefs/${r.body.id}`)).body;
    expect(again.sections[1].items).toEqual([]);
    expect(again.sections[3].items).toHaveLength(1);
  });

  test("manual morning run: the sections, the bottom line, the stored row, the event, the log, the search", async () => {
    seed(h); await tasks(h);
    const pushes = await withNotify(h);
    const calls: string[] = [];
    cleanup(); // new harness with a model
    const h2 = harness({ chat: fakeChat(calls) });
    // reuse the seeded database: copy the data over by re-seeding the new one
    seed(h2); await tasks(h2);
    const pushes2 = await withNotify(h2);
    h2.db.query("INSERT INTO board_items (from_sector, to_sector, title, status, created_at, updated_at) VALUES ('secretary', 'secretary', 'Going to the symposium?', 'waiting_owner', 1, 1)").run();
    const r = await h2.call("POST", "/api/briefs/run", { kind: "morning" });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ kind: "morning", date: "2026-12-09", engine: "nuc", bluf: "A normal day, with the essay due first." });
    expect(r.body.text).toContain("class at ten");
    const ids = r.body.sections.map((s: any) => s.id);
    expect(ids).toEqual(["bottom_line", "decisions", "must_do", "recommended", "schedule", "quiet"]);
    const bl = r.body.sections[0];
    expect(bl).toMatchObject({ title: "Bottom line", text: r.body.bluf });
    expect(bl.work_min).toBe(75 + 45);
    expect(bl.free_min).toBe(14 * 60 - 75);
    const must = r.body.sections[2].items;
    expect(must).toHaveLength(1);
    expect(must[0]).toMatchObject({ text: "Finish essay 2", progress: { done: 2, total: 5, unit: "pages" }, est: "60–90 min" });
    expect(r.body.sections[3].items[0].text).toBe("Read chapter 4");
    expect(r.body.sections[1].items[0].text).toBe("Going to the symposium?");
    expect(r.body.sections[4].items.map((i: any) => i.text)).toEqual(["HIST 115", "Due: Essay 2 due"]);
    expect(calls[0]).toContain("Finish essay 2");
    expect((await h2.call("GET", "/api/briefs/latest?kind=morning")).body.brief.id).toBe(r.body.id);
    expect((await h2.call("GET", "/api/briefs/latest?kind=evening")).body.brief).toBeNull();
    expect((await h2.call("GET", "/api/briefs?limit=5")).body.briefs).toHaveLength(1);
    expect((await h2.call("GET", `/api/briefs/${r.body.id}`)).body.id).toBe(r.body.id);
    await Bun.sleep(30);
    expect(pushes2).toHaveLength(1);
    expect(notifyLog(h2)[0]).toMatchObject({ kind: "brief-ready", body: "Morning brief is ready", url: `/#/secretary/briefs/${r.body.id}` });
    expect(h2.db.query("SELECT sector, engine, what FROM engine_log").all()).toEqual([{ sector: "secretary", engine: "nuc", what: "morning brief" }]);
    expect((await h2.call("GET", "/api/search?q=essay&kinds=briefs")).body.results[0].link).toBe(`#/secretary/briefs/${r.body.id}`);
    void pushes;
  });

  test("evening brief: needs you first, tomorrow's big items only, no recap; the model's failure falls back to the script's words", async () => {
    cleanup();
    const h2 = harness({ chat: async () => { throw new Error("model down"); }, start: at("18:00") });
    seed(h2);
    const mail = (id: number, o: { subject: string; priority: string; needs_reply?: number; done_at?: number | null; bulk?: number }) =>
      h2.db.query(`INSERT INTO mail_items (id, message_id, account, thread_key, from_name, from_addr, subject, received_at, priority, needs_reply, summary, triage_status, done_at, bulk, created_at)
        VALUES ($id, $mid, 'a', $mid, 'Dr. Lee', 'lee@example.com', $subject, $now, $priority, $nr, 'Wants an answer', 'done', $done, $bulk, 0)`)
        .run({ id, mid: `<${id}@x>`, subject: o.subject, now: at("12:00"), priority: o.priority, nr: o.needs_reply ?? 1, done: o.done_at ?? null, bulk: o.bulk ?? 0 });
    mail(1, { subject: "Advising slot by Friday", priority: "high" });
    mail(2, { subject: "Already handled", priority: "high", done_at: 5 });
    mail(3, { subject: "Newsletter", priority: "high", bulk: 1 });
    mail(4, { subject: "Low one", priority: "low" });
    h2.db.query("INSERT INTO board_items (from_sector, to_sector, title, status, created_at, updated_at) VALUES ('secretary', 'secretary', 'Going to the symposium?', 'waiting_owner', 1, 1)").run();
    const a = await h2.call("POST", "/api/tasks", { title: "Gym", due_date: "2026-12-09" });
    await h2.call("POST", `/api/tasks/${a.body.id}/done`);
    await h2.call("POST", "/api/tasks", { title: "Lab report", due_date: "2026-12-09", priority: "urgent" });
    await h2.call("POST", "/api/tasks", { title: "Prep for seminar", due_date: "2026-12-10" });
    await h2.call("POST", "/api/tasks", { title: "Tidy desk", due_date: "2026-12-14", priority: "week" });
    const r = await h2.call("POST", "/api/briefs/run", { kind: "evening" });
    expect(r.status).toBe(201);
    expect(r.body.sections.map((s: any) => s.id)).toEqual(["bottom_line", "needs_you", "tomorrow"]);
    expect(r.body.sections[1].items.map((i: any) => i.text)).toEqual(["Dr. Lee: Advising slot by Friday", "Going to the symposium?"]);
    const tmw = r.body.sections[2].items.map((i: any) => i.text);
    expect(tmw).toEqual(["1 class, starting 2:00 PM", "Lab report"]);
    expect(r.body.sections[2].note).toContain("smaller task");
    expect(r.body.sections[2].items[1].detail).toContain("carried over");
    expect(tmw).not.toContain("Gym");
    expect(tmw).not.toContain("Tidy desk");
    expect(r.body.text).toContain("Advising slot by Friday");
    expect(r.body.text).not.toContain("Gym");
    expect(h2.db.query("SELECT what FROM engine_log").all()).toEqual([{ what: "evening brief (script wording)" }]);
    // running it again adds a fresh brief that becomes the latest
    const r2 = await h2.call("POST", "/api/briefs/run", { kind: "evening" });
    expect(r2.body.id).toBeGreaterThan(r.body.id);
    expect((await h2.call("GET", "/api/briefs/latest?kind=evening")).body.brief.id).toBe(r2.body.id);
  });

  test("works on an empty database, and with no model at all", async () => {
    const r = await h.call("POST", "/api/briefs/run", { kind: "morning" });
    expect(r.status).toBe(201);
    expect(r.body.sections[2]).toMatchObject({ id: "must_do", items: [] });
    expect(r.body.bluf).toContain("Light day");
  });

  test("validates the run, and a slow model gives 202 then the event", async () => {
    expect((await h.call("POST", "/api/briefs/run", { kind: "weekly" })).status).toBe(400);
    expect((await h.call("GET", "/api/briefs?limit=0")).status).toBe(400);
    expect((await h.call("GET", "/api/briefs/latest?kind=x")).status).toBe(400);
    expect((await h.call("GET", "/api/briefs/99")).status).toBe(404);
    cleanup();
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    const h2 = harness({ chat: async () => { await gate; return JSON.stringify({ bluf: "Slow but fine day today.", spoken: "Slow but fine day today, nothing else going on." }); } });
    setRunWaitForTests(20);
    const first = await h2.call("POST", "/api/briefs/run", { kind: "morning" });
    expect(first.status).toBe(202);
    const second = await h2.call("POST", "/api/briefs/run", { kind: "morning" }); // joins the run in progress
    expect(second.status).toBe(202);
    release();
    await Bun.sleep(50);
    expect((await h2.call("GET", "/api/briefs")).body.briefs).toHaveLength(1);
    setRunWaitForTests(20_000);
  });

  test("scheduled jobs: write once a day, skip a late catch-up", async () => {
    cleanup();
    const sched = new Scheduler({ now: () => h.clock.now });
    const h2 = harness({ jobs: true, scheduler: sched, chat: fakeChat() });
    sched.attach(h2.db);
    const r1 = await sched.runNow("core.brief-morning", "schedule");
    expect(r1?.ok).toBe(1);
    expect((await h2.call("GET", "/api/briefs")).body.briefs).toHaveLength(1);
    await sched.runNow("core.brief-morning", "schedule"); // same day: nothing new
    expect((await h2.call("GET", "/api/briefs")).body.briefs).toHaveLength(1);
    await sched.runNow("core.brief-evening", "catch-up"); // at noon the evening brief isn't due: skipped
    expect((await h2.call("GET", "/api/briefs?kind=evening")).body.briefs).toHaveLength(0);
    await sched.runNow("core.brief-evening", "schedule");
    expect((await h2.call("GET", "/api/briefs?kind=evening")).body.briefs).toHaveLength(1);
    const cron = (sched as any).jobs.get("core.brief-morning").spec;
    expect([cron.cron, cron.tz]).toEqual(["30 6 * * *", "America/Chicago"]);
    expect((sched as any).jobs.get("core.brief-evening").spec.cron).toBe("0 18 * * *");
  });
});
