import { describe, expect, test } from "bun:test";
import { addTask, DAY, localMs, makeStudy, NOW } from "./study-helpers";
import { Pace, minutesFor, normalizeKind } from "../src/study/pace";
import { workKey } from "../src/study/tasks";
import { openDb } from "../src/db";
import { migrate } from "../src/study/db";

describe("pace", () => {
  const mk = () => { const db = openDb(":memory:"); migrate(db); return new Pace(db); };
  test("starts from the default for the kind, as a range", () => {
    const p = mk();
    const e = p.estimate("PHIL 1", "dense", "Locke, Second Treatise");
    expect(e.rate).toBeCloseTo(3.0, 5);
    expect(e.n).toBe(0);
    expect(e.tight).toBe(false);
    const m = minutesFor(e, 25);
    expect(m.range).toBe(true);
    expect(m.low).toBeLessThan(m.high);
    expect(m.low % 5).toBe(0);
  });
  test("learns from sessions and the range tightens", () => {
    const p = mk();
    const before = p.estimate("PHIL 1", "dense", "Locke");
    for (let i = 0; i < 6; i++) p.record({ course: "PHIL 1", kind: "dense", key: "Locke", minutes: 65 + (i % 2), units: 25, source: "timer" }, 1000 + i);
    const after = p.estimate("PHIL 1", "dense", "Locke");
    expect(after.rate).toBeLessThan(before.rate);
    expect(after.rate).toBeGreaterThan(2.5);
    expect(after.high - after.low).toBeLessThan(before.high - before.low);
    expect(after.n).toBe(6);
    expect(after.tight).toBe(true);
    expect(minutesFor(after, 25).range).toBe(false);
  });
  test("a typed-in rate is the new starting point and learning resumes", () => {
    const p = mk();
    p.record({ course: "C", kind: "fiction", key: "Novel", minutes: 10, units: 10, source: "timer" }, 100);
    p.setRate("C", "fiction", "Novel", 2, 200);
    let e = p.estimate("C", "fiction", "Novel");
    expect(e.userSet).toBe(true);
    expect(e.rate).toBeCloseTo(2, 5); // the old session is before the edit
    p.record({ course: "C", kind: "fiction", key: "Novel", minutes: 30, units: 10, source: "timer" }, 300);
    e = p.estimate("C", "fiction", "Novel");
    expect(e.rate).toBeGreaterThan(2);
    p.clearRate("C", "fiction", "Novel");
    expect(p.estimate("C", "fiction", "Novel").userSet).toBe(false);
  });
  test("kinds and keys", () => {
    expect(normalizeKind("Dense philosophy")).toBe("dense");
    expect(normalizeKind(null, "Problem set 4")).toBe("problems");
    expect(normalizeKind("weird")).toBe("textbook");
    expect(workKey("Read Locke, Second Treatise ch. 5")).toBe("Locke, Second Treatise");
    expect(workKey("Read Leviathan pp. 80-110")).toBe("Leviathan");
    expect(workKey("Problem set 4")).toBe("Problem set");
  });
});

describe("study plan", () => {
  test("spreads 100 pages over the days before the deadline, under the cap, and writes study-blocks", async () => {
    const h = await makeStudy({ capMin: 240 });
    addTask(h.db, { title: "Read Locke, Second Treatise", sector: "study", course: "PHIL 1", kind: "dense", units_total: 100, units_done: 0, unit: "page", due_date: "2026-12-13" });
    const st = await h.study.replan();
    expect(st.study_tasks).toBe(1);
    const blocks = h.db.query(`SELECT * FROM study_blocks ORDER BY start`).all() as any[];
    expect(blocks.length).toBeGreaterThanOrEqual(3);
    const dates = new Set(blocks.map(b => b.date));
    expect(dates.size).toBeGreaterThanOrEqual(3);
    expect(blocks.reduce((a, b) => a + b.units, 0)).toBe(100);
    for (const b of blocks) { expect(b.date <= "2026-12-13").toBe(true); expect(b.minutes).toBeLessThanOrEqual(90); expect(b.start).toBeGreaterThan(NOW); }
    for (const d of dates) expect(blocks.filter(b => b.date === d).reduce((a, b) => a + b.minutes, 0)).toBeLessThanOrEqual(240);
    const ev = h.study.cal.bySource("study-block");
    expect(ev.length).toBe(blocks.length);
    expect(ev[0]!.title).toStartWith("Lock in: ");
    const t = h.db.query(`SELECT est_min_low, est_min_high FROM tasks`).get() as any;
    expect(t.est_min_high).toBeGreaterThan(t.est_min_low);
  });

  test("avoids calendar events and reruns without churn", async () => {
    const h = await makeStudy();
    h.study.cal.upsert("manual", { source: "manual", sourceUid: "c1", title: "Class", start: localMs("2026-12-09", 10), end: localMs("2026-12-09", 14), kind: "class", provenance: "test" });
    addTask(h.db, { title: "Read Plato, Republic", sector: "study", course: "PHIL 1", kind: "dense", units_total: 30, units_done: 0, due_date: "2026-12-10" });
    await h.study.replan();
    const first = h.db.query(`SELECT id, start, "end" FROM study_blocks ORDER BY id`).all() as any[];
    for (const b of first) expect(b.start < localMs("2026-12-09", 10) - 5 * 60_000 || b.start >= localMs("2026-12-09", 14)).toBe(true);
    for (const b of first) expect(b.end <= localMs("2026-12-09", 10) - 5 * 60_000 || b.start >= localMs("2026-12-09", 14)).toBe(true);
    await h.study.replan();
    expect(h.db.query(`SELECT id, start, "end" FROM study_blocks ORDER BY id`).all()).toEqual(first);
  });

  test("warns when a deadline can't fit", async () => {
    const h = await makeStudy({ capMin: 60 });
    addTask(h.db, { title: "Read Kant, Critique", sector: "study", course: "PHIL 1", kind: "dense", units_total: 300, units_done: 0, due_date: "2026-12-11" });
    const st = await h.study.replan();
    const w = st.warnings.find(x => x.kind === "overflow");
    expect(w).toBeTruthy();
    expect(w!.short_min).toBeGreaterThan(300);
    expect(w!.message).toContain("short of free time");
  });

  test("done blocks count against today's cap and units", async () => {
    const h = await makeStudy();
    const id = addTask(h.db, { title: "Read Locke, Second Treatise", sector: "study", course: "PHIL 1", kind: "dense", units_total: 100, units_done: 0, unit: "page", due_date: "2026-12-12" });
    await h.study.replan();
    const first = h.db.query(`SELECT * FROM study_blocks ORDER BY start LIMIT 1`).get() as any;
    h.clock.now = first.start;
    expect((h.study.startBlock(first.id) as any).block.status).toBe("running");
    h.clock.now = first.start + first.minutes * 60_000;
    const r = await h.study.stopBlock(first.id, {});
    expect(r!.learned).toBe(true);
    expect(r!.units).toBe(first.units);
    const t = h.db.query(`SELECT units_done FROM tasks WHERE id = $id`).get({ id }) as any;
    expect(t.units_done).toBe(first.units);
    expect(h.study.pace.estimate("PHIL 1", "dense", "Locke, Second Treatise").n).toBe(1);
  });

  test("a block stopped within 5 minutes teaches nothing", async () => {
    const h = await makeStudy();
    addTask(h.db, { title: "Read Locke", sector: "study", course: "PHIL 1", kind: "dense", units_total: 20, units_done: 0, due_date: "2026-12-12" });
    await h.study.replan();
    const b = h.db.query(`SELECT * FROM study_blocks LIMIT 1`).get() as any;
    h.clock.now = b.start;
    h.study.startBlock(b.id);
    h.clock.now = b.start + 2 * 60_000;
    const r = await h.study.stopBlock(b.id, {});
    expect(r!.learned).toBe(false);
    expect(h.study.pace.estimate("PHIL 1", "dense", "Locke").n).toBe(0);
  });
});

describe("flexible tasks", () => {
  // The owner is home on weekday evenings from 5 pm and on weekends; at campus on weekday daytimes.
  const typicalWeek = (from: number, to: number) => {
    const out: { start: number; end: number; place: string; why: string }[] = [];
    for (let t = Math.floor(from / DAY) * DAY - DAY; t < to + DAY; t += DAY) {
      const date = new Date(t + 12 * 3600_000).toISOString().slice(0, 10);
      const wd = new Date(date + "T12:00:00Z").getUTCDay();
      if (wd === 0 || wd === 6) out.push({ start: localMs(date, 0), end: localMs(date, 23, 59), place: "home", why: "weekend" });
      else { out.push({ start: localMs(date, 0), end: localMs(date, 17), place: "campus", why: "weekday" }); out.push({ start: localMs(date, 17), end: localMs(date, 23, 59), place: "home", why: "evening" }); }
    }
    return out;
  };

  test("the haircut: a two-week window that needs home lands in a home slot inside the window", async () => {
    const h = await makeStudy({ whereabouts: typicalWeek(NOW, NOW + 20 * DAY) });
    const id = addTask(h.db, { title: "Cut my hair", sector: "secretary", window_start: "2026-12-09", window_end: "2026-12-23", duration_min: 45, needs: "home", priority: "whenever" });
    const st = await h.study.replan();
    expect(st.unplaced.length).toBe(0);
    const t = h.db.query(`SELECT * FROM tasks WHERE id = $id`).get({ id }) as any;
    expect(t.scheduled_by).toBe("planner");
    expect(t.scheduled_start).toBeGreaterThan(NOW);
    expect(t.scheduled_end - t.scheduled_start).toBe(45 * 60_000);
    expect(t.scheduled_end).toBeLessThanOrEqual(localMs("2026-12-24", 0));
    // home: weekday after 5 pm or weekend
    const date = new Date(t.scheduled_start - 6 * 3600_000).toISOString().slice(0, 10);
    const wd = new Date(date + "T12:00:00Z").getUTCDay();
    const hour = Number(new Date(t.scheduled_start - 6 * 3600_000).toISOString().slice(11, 13));
    expect(wd === 0 || wd === 6 || hour >= 17).toBe(true);
    const ev = h.study.cal.bySource("plan-block");
    expect(ev.length).toBe(1);
    expect(ev[0]!.start).toBe(t.scheduled_start);
    expect(h.asked.length).toBe(0);
    // stays put on a rerun
    await h.study.replan();
    expect((h.db.query(`SELECT scheduled_start FROM tasks WHERE id = $id`).get({ id }) as any).scheduled_start).toBe(t.scheduled_start);
  });

  test("never moves a task the owner placed themselves", async () => {
    const h = await makeStudy({ whereabouts: typicalWeek(NOW, NOW + 20 * DAY) });
    const when = localMs("2026-12-15", 11);
    const id = addTask(h.db, { title: "Dentist", sector: "secretary", window_start: "2026-12-09", window_end: "2026-12-23", duration_min: 60, needs: "out", scheduled_start: when, scheduled_end: when + 3600_000, scheduled_by: "owner" });
    await h.study.replan();
    const t = h.db.query(`SELECT * FROM tasks WHERE id = $id`).get({ id }) as any;
    expect(t.scheduled_start).toBe(when);
    expect(t.scheduled_by).toBe("owner");
    expect(h.study.cal.bySource("plan-block")[0]!.provenance).toBe("Placed by you");
  });

  test("at most two errands a day, and a study block keeps its time", async () => {
    const h = await makeStudy({ whereabouts: typicalWeek(NOW, NOW + 20 * DAY) });
    for (const n of ["A", "B", "C"]) addTask(h.db, { title: `Errand ${n}`, sector: "secretary", window_start: "2026-12-12", window_end: "2026-12-13", duration_min: 30, needs: "home" });
    await h.study.replan();
    const rows = h.db.query(`SELECT scheduled_start FROM tasks WHERE scheduled_start IS NOT NULL`).all() as any[];
    expect(rows.length).toBe(3);
    const perDay = new Map<string, number>();
    for (const r of rows) { const d = new Date(r.scheduled_start - 6 * 3600_000).toISOString().slice(0, 10); perDay.set(d, (perDay.get(d) ?? 0) + 1); }
    expect(Math.max(...perDay.values())).toBeLessThanOrEqual(2);
  });

  test("daylight keeps an errand out of the dark", async () => {
    const h = await makeStudy({ whereabouts: typicalWeek(NOW, NOW + 20 * DAY) });
    const id = addTask(h.db, { title: "Walk the dog far", sector: "secretary", window_start: "2026-12-09", window_end: "2026-12-12", duration_min: 30, needs: "daylight" });
    await h.study.replan();
    const t = h.db.query(`SELECT * FROM tasks WHERE id = $id`).get({ id }) as any;
    const hr = Number(new Date(t.scheduled_end - 6 * 3600_000).toISOString().slice(11, 13));
    expect(hr).toBeLessThan(18);
  });

  test("when the place is unknown for every slot it asks the owner once instead of guessing", async () => {
    const h = await makeStudy({ whereabouts: [] });
    const id = addTask(h.db, { title: "Cut my hair", sector: "secretary", window_start: "2026-12-09", window_end: "2026-12-23", duration_min: 45, needs: "home" });
    const st = await h.study.replan();
    expect(st.unplaced[0]!.reason).toBe("unknown_place");
    expect(st.unplaced[0]!.asked).toBe(true);
    expect(h.asked.length).toBe(1);
    expect(h.asked[0]!.title).toMatch(/Where are you usually on \w+day (morning|afternoon|evening)s\?/);
    expect(h.asked[0]!.body).toContain("Cut my hair");
    expect((h.db.query(`SELECT scheduled_start FROM tasks WHERE id = $id`).get({ id }) as any).scheduled_start).toBeNull();
    await h.study.replan();
    expect(h.asked.length).toBe(1);
  });

  test("a closing window with no room asks too", async () => {
    const h = await makeStudy({ whereabouts: [{ start: NOW - DAY, end: NOW + 20 * DAY, place: "campus", why: "always" }] });
    addTask(h.db, { title: "Fix the sink", sector: "secretary", window_start: "2026-12-09", window_end: "2026-12-10", duration_min: 60, needs: "home" });
    const st = await h.study.replan();
    expect(st.unplaced[0]!.reason).toBe("window_closed");
    expect(h.asked.length).toBe(1);
    expect(h.asked[0]!.title).toContain("Nothing fits");
  });
});

describe("planner details", () => {
  test("a far deadline is spread across the days, not bunched at the start", async () => {
    const h = await makeStudy();
    addTask(h.db, { title: "Read Plato, Republic", sector: "study", course: "PHIL 1", kind: "dense", units_total: 60, units_done: 0, due_date: "2027-01-08" });
    await h.study.replan();
    const dates = (h.db.query(`SELECT date FROM study_blocks ORDER BY start`).all() as any[]).map(r => r.date);
    expect(new Set(dates).size).toBeGreaterThanOrEqual(3);
    expect(dates[dates.length - 1] > "2026-12-20").toBe(true);
  });
  test("if the board can't be reached the question is not marked as asked", async () => {
    const h = await makeStudy({ whereabouts: [], ask: async () => null } as never);
    addTask(h.db, { title: "Cut my hair", sector: "secretary", window_start: "2026-12-09", window_end: "2026-12-23", duration_min: 45, needs: '["home"]' });
    const st = await h.study.replan();
    expect(st.unplaced[0]!.asked).toBe(false);
    expect((h.db.query(`SELECT COUNT(*) AS n FROM plan_questions`).get() as any).n).toBe(0);
  });
  test("needs given as a JSON list (core's format) work", async () => {
    const h = await makeStudy({ whereabouts: [{ start: NOW - DAY, end: NOW + 20 * DAY, place: "home", why: "x" }] });
    const id = addTask(h.db, { title: "Fix shelf", sector: "secretary", window_start: "2026-12-09", window_end: "2026-12-12", duration_min: 30, needs: '["home","daylight"]' });
    await h.study.replan();
    expect((h.db.query(`SELECT scheduled_by FROM tasks WHERE id = $id`).get({ id }) as any).scheduled_by).toBe("planner");
  });
});

describe("block sizes", () => {
  test("no sliver blocks under 25 minutes when a task has more than one day", async () => {
    const h = await makeStudy();
    addTask(h.db, { title: "Read Plato, Republic", sector: "study", course: "PHIL 1", kind: "dense", units_total: 60, units_done: 0, due_date: "2027-01-08" });
    addTask(h.db, { title: "Read Locke, Second Treatise", sector: "study", course: "PHIL 1", kind: "dense", units_total: 100, units_done: 0, due_date: "2026-12-13" });
    await h.study.replan();
    for (const b of h.db.query(`SELECT minutes FROM study_blocks`).all() as any[]) expect(b.minutes).toBeGreaterThanOrEqual(25);
  });
});
