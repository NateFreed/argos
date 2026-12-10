// The planner: one local job (no Claude) that spreads work over the free time in the calendar.
//   Study work: tasks with units of work left. Earliest deadline first, smoothed across the days
//     before the deadline, under a daily cap (plan_daily_cap_min). Each piece becomes a focus
//     block, written into the calendar as source `study-block`.
//   Flexible tasks (any sector): a window, a duration and what they need ("home", "out", "car",
//     "daylight"...). Each one goes into the first free slot inside its window where the owner is
//     likely to be in the right place, at most two a day, written as source `plan-block`.
//     A task the owner placed themselves (scheduled_by 'owner') never moves. If the place is unknown
//     for every possible slot, or the window is about to close, it asks the owner instead of guessing.
// It never calls a model. It reruns when tasks, deadlines, the calendar or the owner's typical week
// change (index.ts watches a fingerprint).

import type { Database } from "bun:sqlite";
import { shownByDefault, loadChoices } from "../calendar/series";
import type { CalStore, EventInput, EventRow } from "../calendar/store";
import { addDays, isoInZone, localDate, localToUtc, parseDate, spokenDay, startOfLocalDay, utcToLocal } from "../calendar/tz";
import { publish, type AskFn, type Whereabouts, type WhereaboutsFn } from "./hub";
import { minutesFor, normalizeKind, kindInfo, type Pace } from "./pace";
import { boundMs, needsOf, workKey, type Task, type TaskPort } from "./tasks";

const MIN = 60_000;
const DAY = 86_400_000;
const MIN_BLOCK = 25, MAX_BLOCK = 90, BREAK = 15, STUDY_BUF = 10, FLEX_BUF = 15, LEAD = 10;
const STUDY_LO = 8 * 60 + 30, STUDY_HI = 21 * 60 + 30, FLEX_LO = 8 * 60, FLEX_HI = 21 * 60;
const MAX_ERRANDS_PER_DAY = 2;
const HORIZON_DAYS = 28;
export const LIGHT_MAX = 90, NORMAL_MAX = 150;

type Iv = { s: number; e: number };

export type PlanDeps = {
  db: Database; cal: CalStore; tasks: TaskPort; pace: Pace; tz: string; now: number; capMin: number; box: string;
  whereabouts: WhereaboutsFn; ask: AskFn; log?: (m: string) => void;
};

export type BlockRow = {
  id: number; task_id: number; course: string | null; title: string; date: string; start: number; end: number; minutes: number;
  units: number; unit: string | null; est_low: number | null; est_high: number | null; why: string | null; status: string;
  started_at: number | null; stopped_at: number | null; actual_min: number | null; actual_units: number | null;
};

export type Warning = { kind: "overflow" | "heavy_week"; date: string; task_id?: number; message: string; short_min?: number };
export type Unplaced = { task_id: number; title: string; reason: "unknown_place" | "no_room" | "wrong_place" | "window_closed"; message: string; asked: boolean };
export type PlanState = {
  ran_at: number; cap_min: number; warnings: Warning[]; unplaced: Unplaced[]; study_tasks: number; flexible_tasks: number;
  unsized: { task_id: number; title: string }[];
};

// ---------- intervals ----------

function mergeIv(a: Iv[]): Iv[] {
  const s = [...a].filter(x => x.e > x.s).sort((x, y) => x.s - y.s);
  const out: Iv[] = [];
  for (const x of s) { const l = out[out.length - 1]; if (l && x.s <= l.e) l.e = Math.max(l.e, x.e); else out.push({ ...x }); }
  return out;
}
function subtractIv(free: Iv[], busy: Iv[]): Iv[] {
  let cur = free.map(x => ({ ...x }));
  for (const b of mergeIv(busy)) {
    const next: Iv[] = [];
    for (const f of cur) {
      if (b.e <= f.s || b.s >= f.e) { next.push(f); continue; }
      if (b.s > f.s) next.push({ s: f.s, e: b.s });
      if (b.e < f.e) next.push({ s: b.e, e: f.e });
    }
    cur = next;
  }
  return cur;
}
const ceilTo = (ms: number, step = 5 * MIN) => Math.ceil(ms / step) * step;

/** The earliest start (on a 5-minute grid) where `dur` fits in `free` inside [lo, hi] and ok() agrees. */
function findSlot(free: Iv[], dur: number, lo: number, hi: number, ok?: (s: number, e: number) => boolean): number | null {
  for (const f of free) {
    const s0 = ceilTo(Math.max(f.s, lo)), e0 = Math.min(f.e, hi);
    for (let s = s0; s + dur <= e0; s += 5 * MIN) if (!ok || ok(s, s + dur)) return s;
  }
  return null;
}

// ---------- days ----------

type Day = { date: string; ws: number; we: number; free: Iv[]; capLeft: number; load: number; errands: number; blocks: Planned[] };
type Planned = { task: Task; start: number; end: number; minutes: number; units: number; why: string };

const at = (date: string, minutes: number, tz: string) => {
  const p = parseDate(date)!;
  return localToUtc({ ...p, h: Math.floor(minutes / 60), mi: minutes % 60, s: 0 }, tz);
};

// Rough sunrise and sunset (local minutes) by month for central Texas; "daylight" only needs to be roughly right.
const SUN: [number, number][] = [[445, 1070], [430, 1100], [450, 1185], [420, 1210], [395, 1230], [385, 1240], [395, 1235], [415, 1210], [430, 1170], [450, 1125], [410, 1045], [435, 1050]];
const sunOf = (date: string): [number, number] => SUN[Number(date.slice(5, 7)) - 1]!;

const PLACE_NEEDS = new Set(["home", "out", "car", "campus", "computer", "quiet"]);
function placeSatisfies(need: string, place: string): boolean {
  switch (need) {
    case "home": case "quiet": return place === "home";
    case "campus": return place === "campus";
    case "computer": return place === "home" || place === "campus";
    case "out": case "car": return place !== "home" && place !== "unknown";
    default: return true;
  }
}

type Coverage = { ok: boolean; unknown: boolean };
function coverageOf(segs: Whereabouts[] | null, needs: string[], s: number, e: number): Coverage {
  const wanted = needs.filter(n => PLACE_NEEDS.has(n));
  if (!wanted.length) return { ok: true, unknown: false };
  if (!segs) return { ok: false, unknown: true };
  let covered = 0, ok = true, unknown = false;
  for (const g of segs) {
    const o = Math.min(e, g.end) - Math.max(s, g.start);
    if (o <= 0) continue;
    covered += o;
    if (g.place === "unknown") { unknown = true; continue; }
    if (!wanted.every(n => placeSatisfies(n, g.place))) ok = false;
  }
  if (covered < e - s) unknown = true;
  return { ok: ok && !unknown, unknown };
}

// ---------- the plan ----------

const weekday = (ms: number, tz: string) => ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][utcToLocal(ms, tz).wd]!;
const partOfDay = (ms: number, tz: string) => { const h = utcToLocal(ms, tz).h; return h < 12 ? "morning" : h < 17 ? "afternoon" : "evening"; };
const round5 = (m: number) => Math.max(5, Math.round(m / 5) * 5);

function hasUnits(t: Task): boolean { return (t.units_total ?? 0) > 0 && (t.units_done ?? 0) < (t.units_total ?? 0); }
function isFlexible(t: Task): boolean {
  if (hasUnits(t) || (t.units_total ?? 0) > 0) return false;
  return !!(t.window_start || t.window_end || t.duration_min || needsOf(t).length);
}
function isStudyWork(t: Task): boolean { return !isFlexible(t) && (hasUnits(t) || (t.sector === "study" && !!t.due_date)); }

export async function runPlan(d: PlanDeps): Promise<PlanState> {
  const { db, cal, tz, now } = d;
  const today = localDate(now, tz);
  const open = d.tasks.open();
  const study = open.filter(isStudyWork);
  const flex = open.filter(isFlexible);

  // Close out the past: planned blocks that ended unstarted are missed.
  db.query(`UPDATE study_blocks SET status = 'missed' WHERE status = 'planned' AND "end" < $now`).run({ now });

  // Horizon
  let last = addDays(today, 7);
  for (const t of study) if (t.due_date && parseDate(t.due_date) && t.due_date > last) last = t.due_date;
  for (const t of flex) { const we = boundMs(t.window_end ?? t.due_date, "end", tz); if (we) { const dd = localDate(we - 1, tz); if (dd > last) last = dd; } }
  const cap = addDays(today, HORIZON_DAYS);
  if (last > cap) last = cap;
  const dates: string[] = [];
  for (let x = today; x <= last; x = addDays(x, 1)) dates.push(x);
  const hStart = startOfLocalDay(today, tz), hEnd = startOfLocalDay(addDays(last, 1), tz);

  // Busy time from the calendar (the planner's own blocks are re-made, so they don't count).
  const choices = loadChoices(cal);
  const calBusy = cal.range(hStart, hEnd, ["confirmed", "tentative"])
    .filter(r => !r.all_day && r.end > r.start && r.source !== "study-block" && r.source !== "plan-block" && shownByDefault(r, choices));
  const pinnedBlocks = db.query(`SELECT * FROM study_blocks WHERE status IN ('running','done') AND "end" > $a AND start < $b`).all({ a: hStart, b: hEnd }) as BlockRow[];
  const pinnedFlex = flex.filter(t => t.scheduled_by === "owner" && t.scheduled_start && t.scheduled_end);

  const days = new Map<string, Day>();
  const doneToday = pinnedBlocks.filter(b => b.date === today).reduce((a, b) => a + (b.actual_min ?? b.minutes), 0);
  for (const date of dates) {
    const ws = at(date, FLEX_LO, tz), we = at(date, STUDY_HI, tz);
    let from = ws;
    if (date === today) from = Math.max(ws, ceilTo(now + LEAD * MIN));
    const dayBusy: Iv[] = [];
    for (const r of calBusy) if (r.start < we + FLEX_BUF * MIN && r.end > ws - FLEX_BUF * MIN) dayBusy.push({ s: r.start - STUDY_BUF * MIN, e: r.end + STUDY_BUF * MIN });
    for (const b of pinnedBlocks) if (b.start < we && b.end > ws) dayBusy.push({ s: b.start, e: b.end + BREAK * MIN });
    for (const t of pinnedFlex) if (t.scheduled_start! < we && t.scheduled_end! > ws) dayBusy.push({ s: t.scheduled_start! - FLEX_BUF * MIN, e: t.scheduled_end! + FLEX_BUF * MIN });
    const free = from < we ? subtractIv([{ s: from, e: we }], dayBusy) : [];
    days.set(date, { date, ws, we, free, capLeft: Math.max(0, d.capMin - (date === today ? doneToday : 0)), load: 0, errands: 0, blocks: [] });
  }
  const dayList = dates.map(x => days.get(x)!);
  const freeMin = (day: Day, lo = STUDY_LO, hi = STUDY_HI) => day.free.reduce((a, f) => {
    const s = Math.max(f.s, at(day.date, lo, tz)), e = Math.min(f.e, at(day.date, hi, tz));
    return e - s >= MIN_BLOCK * MIN ? a + (e - s) / MIN : a;
  }, 0);
  const carve = (day: Day, s: number, e: number) => { day.free = subtractIv(day.free, [{ s, e }]); };

  // ---------- study work, earliest deadline first ----------
  type Item = { task: Task; due: string; minutes: number; units: number; unit: string; kindId: string; key: string; est: ReturnType<Pace["estimate"]>; left: number; hasDue: boolean };
  const items: Item[] = study.map(t => {
    const kindId = normalizeKind(t.kind, t.title);
    const key = workKey(t.title);
    const est = d.pace.estimate(t.course, kindId, key);
    const left = hasUnits(t) ? (t.units_total! - (t.units_done ?? 0)) : 0;
    const m = left ? minutesFor(est, left) : { low: Math.round((t.est_min_low ?? 30)), mid: Math.round(t.est_min_high ?? 45), high: Math.round(t.est_min_high ?? 45), range: false };
    const hasDue = !!(t.due_date && parseDate(t.due_date));
    return { task: t, due: hasDue ? t.due_date! : addDays(today, 14), minutes: m.mid, units: left, unit: t.unit ?? kindInfo(kindId).unit, kindId, key, est, left, hasDue };
  }).sort((a, b) => a.due.localeCompare(b.due) || a.minutes - b.minutes);

  const alloc = new Map<number, Map<string, number>>(); // task -> date -> minutes
  const short = new Map<number, number>();
  for (const it of items) {
    const allowed = dayList.filter(x => x.date <= it.due && freeMin(x) >= MIN_BLOCK);
    let need = it.minutes;
    const per = new Map<string, number>();
    const capOf = (x: Day) => Math.min(x.capLeft, Math.floor(freeMin(x) * 0.85));
    if (allowed.length) {
      const nUse = Math.max(1, Math.min(allowed.length, Math.floor(need / 40)));
      const rank = (x: Day, i: number) => x.load + (x.date === it.due && allowed.length > 1 ? 30 : 0) + i * 2;
      let pool = allowed.map((x, i) => ({ x, r: rank(x, i) })).sort((a, b) => a.r - b.r).slice(0, nUse).map(o => o.x);
      if (allowed.length >= nUse * 2 && nUse > 1) {
        // a far deadline: spread the sessions evenly across the days, not all in the first few
        const usable = allowed.filter(x => x.date !== it.due);
        const picks = new Set<Day>();
        for (let i = 0; i < nUse; i++) {
          const idx = Math.round((i * (usable.length - 1)) / (nUse - 1));
          const near = [usable[idx], usable[idx + 1], usable[idx - 1]].filter((x): x is Day => !!x && !picks.has(x)).sort((a, b) => a.load - b.load)[0];
          if (near) picks.add(near);
        }
        if (picks.size === nUse) pool = [...picks];
      }
      for (let pass = 0; pass < 2 && need > 0; pass++) {
        while (need > 0) {
          const cand = pool.filter(x => capOf(x) - (per.get(x.date) ?? 0) >= 5).sort((a, b) => a.load + (per.get(a.date) ?? 0) - b.load - (per.get(b.date) ?? 0) || a.date.localeCompare(b.date))[0];
          if (!cand) break;
          const chunk = Math.min(5, need);
          per.set(cand.date, (per.get(cand.date) ?? 0) + chunk);
          cand.load += chunk;
          need -= chunk;
        }
        if (need > 0 && pass === 0) pool = allowed; // the chosen days are full: use every day before the deadline
      }
      // no sliver blocks: fold a piece under 25 minutes into the task's biggest other day that has room
      for (const [date, m] of [...per]) if (m < MIN_BLOCK && per.size > 1) {
        const target = [...per.keys()].filter(k => k !== date).map(k => days.get(k)!).filter(x => capOf(x) - (per.get(x.date) ?? 0) >= m).sort((a, b) => (per.get(b.date) ?? 0) - (per.get(a.date) ?? 0))[0];
        if (target) { per.set(target.date, per.get(target.date)! + m); per.delete(date); days.get(date)!.load -= m; target.load += m; }
      }
      for (const [date, m] of per) days.get(date)!.capLeft -= m;
    }
    alloc.set(it.task.id, per);
    if (need > 0) short.set(it.task.id, need);
  }

  // Turn minutes per day into blocks, earliest deadline first within each day.
  const unitsLeftAfter = new Map<number, number>();
  const placedMin = new Map<number, number>();
  for (const day of dayList) {
    const today_ = items.filter(it => (alloc.get(it.task.id)?.get(day.date) ?? 0) > 0);
    for (const it of today_) {
      let m = alloc.get(it.task.id)!.get(day.date)!;
      const pieces = Math.max(1, Math.ceil(m / MAX_BLOCK));
      const sizes: number[] = [];
      for (let i = 0; i < pieces; i++) { const s = round5(m / (pieces - i)); sizes.push(Math.min(s, m)); m -= sizes[i]!; }
      for (const size of sizes) {
        if (size <= 0) continue;
        let want = size;
        while (want >= 5) {
          const s = findSlot(day.free, Math.min(want, MAX_BLOCK) * MIN, at(day.date, STUDY_LO, tz), at(day.date, STUDY_HI, tz));
          let placed = 0;
          if (s !== null) placed = Math.min(want, MAX_BLOCK);
          else {
            // the biggest hole that still holds a real block
            for (const f of day.free) {
              const lo = Math.max(f.s, at(day.date, STUDY_LO, tz)), hi = Math.min(f.e, at(day.date, STUDY_HI, tz));
              const m2 = Math.floor((hi - ceilTo(lo)) / MIN / 5) * 5;
              if (m2 >= MIN_BLOCK && m2 > placed) placed = Math.min(m2, want, MAX_BLOCK);
            }
            if (placed < MIN_BLOCK) break;
          }
          const start = s ?? findSlot(day.free, placed * MIN, at(day.date, STUDY_LO, tz), at(day.date, STUDY_HI, tz))!;
          day.blocks.push({ task: it.task, start, end: start + placed * MIN, minutes: placed, units: 0, why: "" });
          carve(day, start, start + (placed + BREAK) * MIN);
          want -= placed;
          placedMin.set(it.task.id, (placedMin.get(it.task.id) ?? 0) + placed);
        }
        if (want >= 5) short.set(it.task.id, (short.get(it.task.id) ?? 0) + want);
      }
    }
    day.blocks.sort((a, b) => a.start - b.start);
  }

  // units per block (cumulative rounding so they add up), and the reason line
  for (const it of items) {
    const all = dayList.flatMap(x => x.blocks.filter(b => b.task.id === it.task.id));
    const totalMin = all.reduce((a, b) => a + b.minutes, 0);
    let given = 0, cum = 0;
    const step = it.kindId === "essay" ? 50 : 1;
    all.forEach((b, i) => {
      cum += totalMin ? (b.minutes / totalMin) * it.units : 0;
      const u = i === all.length - 1 && !(short.get(it.task.id) ?? 0) ? it.units - given : Math.max(0, Math.round(cum / step) * step - given);
      b.units = Math.max(0, u);
      given += b.units;
      b.why = it.units
        ? `${it.units} ${it.unit}s left, due ${spokenDay(startOfLocalDay(it.due, tz), now, tz)}. ${b.units} today keeps the days before it even.`
        : `Due ${spokenDay(startOfLocalDay(it.due, tz), now, tz)}.`;
    });
    unitsLeftAfter.set(it.task.id, it.units - given);
    const m = it.units ? minutesFor(it.est, it.units) : null;
    if (m) d.tasks.update(it.task.id, { est_min_low: m.low, est_min_high: m.high }, now);
  }

  // ---------- persist the study blocks ----------
  const existing = db.query(`SELECT * FROM study_blocks WHERE status = 'planned' AND start >= $now`).all({ now }) as BlockRow[];
  const keepIds = new Set<number>();
  const newRows: { b: Planned; item: Item }[] = [];
  for (const day of dayList) for (const b of day.blocks) {
    const it = items.find(i => i.task.id === b.task.id)!;
    newRows.push({ b, item: it });
  }
  db.transaction(() => {
    for (const { b, item } of newRows) {
      const m = b.units ? minutesFor(item.est, b.units) : null;
      const date = localDate(b.start, tz);
      const hit = existing.find(x => !keepIds.has(x.id) && x.task_id === b.task.id && x.start === b.start && x.end === b.end);
      const vals = { taskId: b.task.id, course: b.task.course, title: b.task.title, date, start: b.start, end: b.end, minutes: b.minutes, units: b.units,
        unit: item.unit, low: m?.low ?? null, high: m?.high ?? null, why: b.why, now };
      if (hit) {
        keepIds.add(hit.id);
        db.query(`UPDATE study_blocks SET title=$title, course=$course, minutes=$minutes, units=$units, unit=$unit, est_low=$low, est_high=$high, why=$why WHERE id=$id`).run({ ...vals, id: hit.id } as never);
      } else {
        const id = Number(db.query(`INSERT INTO study_blocks (task_id, course, title, date, start, "end", minutes, units, unit, est_low, est_high, why, status, created_at)
          VALUES ($taskId, $course, $title, $date, $start, $end, $minutes, $units, $unit, $low, $high, $why, 'planned', $now)`).run(vals as never).lastInsertRowid);
        keepIds.add(id);
      }
    }
    for (const x of existing) if (!keepIds.has(x.id)) db.query(`DELETE FROM study_blocks WHERE id = $id`).run({ id: x.id });
  })();

  // ---------- flexible tasks ----------
  const slotRows = db.query(`SELECT * FROM plan_slots`).all() as { task_id: number; start: number; end: number; place: string | null; why: string | null }[];
  const unplaced: Unplaced[] = [];
  const placedFlex: { task: Task; start: number; end: number; place: string | null; why: string }[] = [];
  const flexOrder = flex.filter(t => t.scheduled_by !== "owner").sort((a, b) => {
    const wa = boundMs(a.window_end ?? a.due_date, "end", tz) ?? Infinity, wb = boundMs(b.window_end ?? b.due_date, "end", tz) ?? Infinity;
    return wa - wb || (a.priority === "urgent" ? -1 : 0) - (b.priority === "urgent" ? -1 : 0) || a.id - b.id;
  });
  let segs: Whereabouts[] | null = null;
  const needsPlace = flexOrder.some(t => needsOf(t).some(n => PLACE_NEEDS.has(n)));
  if (needsPlace) {
    let maxEnd = hEnd;
    for (const t of flexOrder) maxEnd = Math.max(maxEnd, Math.min(boundMs(t.window_end ?? t.due_date, "end", tz) ?? 0, hStart + 30 * DAY));
    segs = await d.whereabouts(hStart, Math.min(maxEnd, hStart + 30 * DAY));
  }
  for (const t of flexOrder) {
    const needs = needsOf(t);
    const dur = Math.max(10, Math.min(Number(t.duration_min) || t.est_min_high || 30, 240));
    const ws = Math.max(boundMs(t.window_start, "start", tz) ?? now, now);
    const we = boundMs(t.window_end ?? t.due_date, "end", tz) ?? now + 14 * DAY;
    const daylight = needs.includes("daylight");
    let sawUnknown: number | null = null, sawWrong = false, sawRoom = false;
    let found: { s: number; place: string | null; why: string; day: Day } | null = null;

    const check = (day: Day, s: number, e: number): boolean => {
      if (s < ws || e > we) return false;
      if (daylight) { const [sr, ss] = sunOf(day.date); if (s < at(day.date, sr, tz) || e > at(day.date, ss - 15, tz)) return false; }
      const c = coverageOf(segs, needs, s, e);
      if (c.unknown && sawUnknown === null) sawUnknown = s;
      if (!c.ok && !c.unknown) sawWrong = true;
      return c.ok;
    };

    // keep the slot it already has when it's still good
    const prev = slotRows.find(r => r.task_id === t.id);
    if (prev && t.scheduled_by === "planner" && prev.start > now) {
      const day = days.get(localDate(prev.start, tz));
      if (day && day.free.some(f => f.s <= prev.start && f.e >= prev.end) && day.errands < MAX_ERRANDS_PER_DAY && check(day, prev.start, prev.end)) {
        found = { s: prev.start, place: prev.place, why: prev.why ?? "", day };
      }
    }
    if (!found) for (const day of dayList) {
      if (day.ws + DAY <= ws || day.ws >= we) continue;
      if (day.errands >= MAX_ERRANDS_PER_DAY) continue;
      const lo = at(day.date, FLEX_LO, tz), hi = at(day.date, FLEX_HI, tz);
      if (!day.free.some(f => Math.min(f.e, hi) - Math.max(f.s, lo) >= dur * MIN)) continue;
      sawRoom = true;
      const s = findSlot(day.free, dur * MIN, lo, hi, (a, b) => check(day, a, b));
      if (s !== null) {
        const seg = segs?.find(g => g.start <= s && g.end >= s + dur * MIN);
        found = { s, place: seg?.place ?? null, why: seg?.why ?? "", day };
        break;
      }
    }
    if (found) {
      found.day.errands++;
      carve(found.day, found.s - FLEX_BUF * MIN, found.s + (dur + FLEX_BUF) * MIN);
      placedFlex.push({ task: t, start: found.s, end: found.s + dur * MIN, place: found.place, why: found.why });
      continue;
    }
    const closing = we - now <= 3 * DAY;
    const reason: Unplaced["reason"] = sawUnknown !== null ? "unknown_place" : closing ? "window_closed" : sawWrong ? "wrong_place" : "no_room";
    let asked = false;
    if (reason === "unknown_place" || (closing && reason !== "wrong_place") || (closing && sawRoom)) {
      const kind = reason === "unknown_place" ? "unknown_place" : "window_closing";
      const prevQ = db.query(`SELECT 1 FROM plan_questions WHERE task_id = $id AND kind = $kind`).get({ id: t.id, kind });
      const needTxt = needs.filter(n => PLACE_NEEDS.has(n)).join(" and ");
      const title = kind === "unknown_place"
        ? `Where are you usually on ${weekday(sawUnknown!, tz)} ${partOfDay(sawUnknown!, tz)}s?`
        : `Nothing fits for "${t.title}" before ${localDate(we - 1, tz)}`;
      const body = kind === "unknown_place"
        ? `I'd like to fit "${t.title}" (${dur} min${needTxt ? `, needs ${needTxt}` : ""}) between ${localDate(Math.max(ws, now), tz)} and ${localDate(we - 1, tz)}, but I don't know where you'll be at the times that are free. Tell me your usual ${weekday(sawUnknown!, tz)}, or say when you'd like to do it.`
        : `The window for "${t.title}" closes ${spokenDay(we - 1, now, tz)} and no free time fits${needTxt ? ` where you are ${needTxt}` : ""}. Move the window, pick a time yourself, or drop it?`;
      if (!prevQ) {
        const ref = await d.ask({ title, body, sector: t.sector === "study" || t.sector === "builder" ? t.sector : "secretary" });
        if (ref !== null) {
          db.query(`INSERT OR IGNORE INTO plan_questions (task_id, kind, asked_at, ref, body) VALUES ($id, $kind, $now, $ref, $body)`)
            .run({ id: t.id, kind, now, ref, body } as never);
          asked = true;
        } // else the board isn't reachable: try again on the next run
      } else asked = true;
    }
    unplaced.push({ task_id: t.id, title: t.title, reason,
      message: reason === "unknown_place" ? "I don't know where you'll be at the free times." : reason === "window_closed" ? "The window is about to close with no slot." : reason === "wrong_place" ? "The free times are somewhere that doesn't fit what it needs." : "No free time in the window yet.", asked });
  }

  // write the slots to the tasks and the calendar
  db.transaction(() => {
    const keep = new Set(placedFlex.map(p => p.task.id));
    for (const p of placedFlex) {
      db.query(`INSERT INTO plan_slots (task_id, start, "end", place, why, created_at) VALUES ($id, $s, $e, $place, $why, $now)
                ON CONFLICT(task_id) DO UPDATE SET start = excluded.start, "end" = excluded.end, place = excluded.place, why = excluded.why`)
        .run({ id: p.task.id, s: p.start, e: p.end, place: p.place, why: p.why, now } as never);
    }
    for (const r of slotRows) if (!keep.has(r.task_id)) db.query(`DELETE FROM plan_slots WHERE task_id = $id`).run({ id: r.task_id });
  })();
  for (const p of placedFlex) {
    if (p.task.scheduled_start !== p.start || p.task.scheduled_end !== p.end || p.task.scheduled_by !== "planner")
      d.tasks.update(p.task.id, { scheduled_start: p.start, scheduled_end: p.end, scheduled_by: "planner" }, now);
  }
  for (const u of unplaced) {
    const t = flex.find(x => x.id === u.task_id)!;
    if (t.scheduled_by === "planner" && t.scheduled_start) d.tasks.update(t.id, { scheduled_start: null, scheduled_end: null, scheduled_by: null }, now);
  }

  const provenance = `Planned on the ${d.box}`;
  const studyRows = db.query(`SELECT * FROM study_blocks WHERE status IN ('planned','running','done') AND start >= $a ORDER BY start`).all({ a: now - 14 * DAY }) as BlockRow[];
  const studyEvents: EventInput[] = studyRows.map(b => ({
    source: "study-block", sourceUid: `blk-${b.id}`, title: `Lock in: ${b.title}`, start: b.start, end: b.end, course: b.course, kind: "event" as const,
    provenance, details: { taskId: b.task_id, blockId: b.id, minutes: b.minutes, units: b.units, unit: b.unit, status: b.status },
  }));
  const planEvents: EventInput[] = [
    ...placedFlex.map(p => ({ task: p.task, start: p.start, end: p.end, by: "planner", place: p.place })),
    ...pinnedFlex.map(t => ({ task: t, start: t.scheduled_start!, end: t.scheduled_end!, by: "owner", place: null as string | null })),
  ].map(p => ({
    source: "plan-block" as const, sourceUid: `task-${p.task.id}`, title: p.task.title, start: p.start, end: p.end, course: p.task.course, kind: "event" as const,
    provenance: p.by === "owner" ? "Placed by you" : provenance, details: { taskId: p.task.id, by: p.by, place: p.place },
  }));
  cal.syncFeed("study-blocks", studyEvents, now);
  cal.syncFeed("plan-blocks", planEvents, now);

  // ---------- warnings, days ahead ----------
  const warnings: Warning[] = [];
  for (const it of items) {
    const s = short.get(it.task.id) ?? 0;
    if (s >= 5) {
      const h = s >= 60 ? `${Math.floor(s / 60)} h${s % 60 ? ` ${s % 60} min` : ""}` : `${s} min`;
      warnings.push({ kind: "overflow", date: it.due, task_id: it.task.id, short_min: s,
        message: `${it.task.title} (due ${spokenDay(startOfLocalDay(it.due, tz), now, tz)}) is about ${h} short of free time. Move something, raise the daily cap, or drop part of it.` });
    }
  }
  for (const [i, day] of dayList.entries()) {
    if (day.date.slice(0, 10) && utcToLocal(startOfLocalDay(day.date, tz) + 12 * 3600_000, tz).wd === 1 || i === 0) {
      const week = dayList.slice(i, i + 7);
      const planned = week.reduce((a, x) => a + x.blocks.reduce((b, p) => b + p.minutes, 0), 0);
      if (week.length >= 5 && planned > d.capMin * 5 * 0.9) warnings.push({ kind: "heavy_week", date: day.date, message: `The week of ${day.date} is packed: ${Math.round(planned / 6) / 10} h of focus blocks against a ${d.capMin / 60} h daily cap.` });
    }
  }

  const unsized = items.filter(i => !i.units).map(i => ({ task_id: i.task.id, title: i.task.title }));
  const state: PlanState = { ran_at: now, cap_min: d.capMin, warnings, unplaced, study_tasks: items.length, flexible_tasks: flex.length, unsized };
  db.query(`INSERT INTO study_state (key, value, updated_at) VALUES ('plan', $v, $now) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run({ v: JSON.stringify(state), now });
  publish("study"); publish("calendar");
  d.log?.(`study plan: ${items.length} study task(s), ${studyRows.length} block(s), ${placedFlex.length}/${flex.length} errand(s) placed, ${warnings.length} warning(s)`);
  return state;
}

export const loadClass = (minutes: number): "none" | "light" | "normal" | "heavy" =>
  minutes <= 0 ? "none" : minutes <= LIGHT_MAX ? "light" : minutes <= NORMAL_MAX ? "normal" : "heavy";

export function lastPlan(db: Database): PlanState | null {
  const r = db.query(`SELECT value FROM study_state WHERE key = 'plan'`).get() as { value: string } | null;
  try { return r ? JSON.parse(r.value) : null; } catch { return null; }
}

/** The plan as the screens draw it: days with their blocks, load and free time. */
export function planView(db: Database, tz: string, now: number, days = 14) {
  const today = localDate(now, tz);
  const to = startOfLocalDay(addDays(today, days), tz);
  const rows = db.query(`SELECT * FROM study_blocks WHERE status != 'missed' AND start >= $a AND start < $b ORDER BY start`).all({ a: startOfLocalDay(today, tz), b: to }) as BlockRow[];
  const out: { date: string; minutes: number; load: string; blocks: unknown[] }[] = [];
  for (let i = 0; i < days; i++) {
    const date = addDays(today, i);
    const blocks = rows.filter(b => b.date === date);
    const minutes = blocks.reduce((a, b) => a + b.minutes, 0);
    out.push({ date, minutes, load: loadClass(minutes), blocks: blocks.map(b => blockJson(b, tz)) });
  }
  type Slot = { task_id: number; start: number; end: number; place: string | null; why: string | null; title?: string | null; by?: string | null };
  let errands: Slot[];
  try {
    errands = db.query(`SELECT p.*, t.title AS title, t.scheduled_by AS by FROM plan_slots p LEFT JOIN tasks t ON t.id = p.task_id WHERE p."end" > $a ORDER BY p.start`).all({ a: now }) as Slot[];
  } catch { errands = db.query(`SELECT * FROM plan_slots WHERE "end" > $a ORDER BY start`).all({ a: now }) as Slot[]; }
  return { tz, today, days: out, errands: errands.map(e => ({ task_id: e.task_id, title: e.title ?? null, date: localDate(e.start, tz), start: isoInZone(e.start, tz), end: isoInZone(e.end, tz), place: e.place, why: e.why })), state: lastPlan(db) };
}

export function blockJson(b: BlockRow, tz: string) {
  return { id: b.id, task_id: b.task_id, course: b.course, title: b.title, date: b.date, start: isoInZone(b.start, tz), end: isoInZone(b.end, tz),
    minutes: b.minutes, units: b.units, unit: b.unit, est_low: b.est_low, est_high: b.est_high, why: b.why, status: b.status,
    started_at: b.started_at, actual_min: b.actual_min };
}

export type { EventRow };
