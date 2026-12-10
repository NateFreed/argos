// Where the owner is likely to be. No location tracking: this is inferred from the calendar (a class
// or an event with a place implies that place, plus the travel around it), then the typical week
// they set in Settings, then "unknown". Unknown stays unknown; the planner asks rather than guesses.

import type { Router } from "../mail/http";
import { fail, json } from "../mail/http";
import { localToUtc, utcToLocal } from "../calendar/tz";
import { addDays, dateOf, getCtx, startOfDate, validDate } from "../core/ctx";
import { getAppSettings } from "./index";

export type Segment = { start: number; end: number; place: string; why: string };
type Cand = { start: number; end: number; place: string; why: string; rank: number };

const TRAVEL_MS = 20 * 60_000;
const ONLINE = /\b(zoom|teams|meet\.google|webex|online|virtual|remote|phone|call)\b|https?:\/\//i;
const CAMPUS = /\b(campus|hall|library|room|building|lab|classroom|auditorium|center|centre)\b/i;
const HOME = /\bhome\b/i;

type Ev = { title: string; start: number; end: number; all_day: number; kind: string; location: string | null; course: string | null };

function calendarEvents(from: number, to: number): Ev[] {
  const c = getCtx();
  try {
    return c.db.query(`SELECT e.title, e.start, e."end", e.all_day, e.kind, e.location, e.course FROM cal_events e
      WHERE e.start < $to AND e."end" > $from AND e.all_day = 0 AND e.status IN ('confirmed', 'tentative')
        AND (e.optional = 0 OR EXISTS (SELECT 1 FROM cal_answers a WHERE a.source = e.source AND a.source_uid = e.source_uid AND a.answer = 'going'))
        AND e.kind IN ('class', 'event', 'invite')`).all({ from, to }) as Ev[];
  } catch { return []; } // no calendar tables (tests)
}

/** What a calendar event says about where they'll be, or null when it says nothing. */
export function placeOfEvent(e: Pick<Ev, "kind" | "location" | "title">, placeIds: string[]): { place: string; why: string } | null {
  const loc = (e.location ?? "").trim();
  if (e.kind === "class") {
    if (loc && ONLINE.test(loc)) return null;
    return placeIds.includes("campus") ? { place: "campus", why: `Class: ${e.title}` } : null;
  }
  if (!loc || ONLINE.test(loc)) return null;
  if (HOME.test(loc) && placeIds.includes("home")) return { place: "home", why: `${e.title} at ${loc}` };
  if (CAMPUS.test(loc) && placeIds.includes("campus")) return { place: "campus", why: `${e.title} at ${loc}` };
  return placeIds.includes("out") ? { place: "out", why: `${e.title} at ${loc}` } : null;
}

export function whereabouts(from: number, to: number): Segment[] {
  const c = getCtx();
  const s = getAppSettings();
  const ids = s.places.map(p => p.id);
  const cands: Cand[] = [];
  for (const e of calendarEvents(from - TRAVEL_MS, to + TRAVEL_MS)) {
    const p = placeOfEvent(e, ids);
    if (!p) continue;
    cands.push({ start: e.start, end: e.end, place: p.place, why: p.why, rank: 3 });
    if (ids.includes("out") && p.place !== "home") {
      cands.push({ start: e.start - TRAVEL_MS, end: e.start, place: "out", why: `Travel to ${e.title}`, rank: 2 });
      cands.push({ start: e.end, end: e.end + TRAVEL_MS, place: "out", why: `Travel from ${e.title}`, rank: 2 });
    }
  }
  // typical week, day by day in the hub zone
  let day = dateOf(from, c.tz);
  const last = dateOf(to - 1, c.tz);
  for (let guard = 0; day <= last && guard < 40; guard++, day = addDays(day, 1)) {
    const [y, m, d] = day.split("-").map(Number) as [number, number, number];
    const wd = utcToLocal(startOfDate(day, c.tz) + 12 * 3_600_000, c.tz).wd;
    for (const r of s.typical_week) {
      if (!r.days.includes(wd)) continue;
      const [sh, sm] = r.start.split(":").map(Number) as [number, number];
      const [eh, em] = r.end.split(":").map(Number) as [number, number];
      cands.push({
        start: localToUtc({ y, m, d, h: sh, mi: sm, s: 0 }, c.tz), end: localToUtc({ y, m, d, h: eh, mi: em, s: 0 }, c.tz),
        place: r.place, why: "Your typical week", rank: 1,
      });
    }
  }
  const cuts = new Set<number>([from, to]);
  for (const k of cands) { if (k.start > from && k.start < to) cuts.add(k.start); if (k.end > from && k.end < to) cuts.add(k.end); }
  const pts = [...cuts].sort((a, b) => a - b);
  const out: Segment[] = [];
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i]!, b = pts[i + 1]!;
    let best: Cand | null = null;
    for (const k of cands) if (k.start <= a && k.end >= b && (!best || k.rank > best.rank)) best = k;
    const seg: Segment = best ? { start: a, end: b, place: best.place, why: best.why } : { start: a, end: b, place: "unknown", why: "Nothing says where you will be" };
    const prev = out[out.length - 1];
    if (prev && prev.place === seg.place && prev.why === seg.why && prev.end === seg.start) prev.end = seg.end;
    else out.push(seg);
  }
  return out;
}

function parseBound(v: string | null, endOfDay: boolean): number | null {
  if (v === null) return null;
  if (validDate(v)) return startOfDate(endOfDay ? addDays(v, 1) : v);
  const n = Number(v);
  return Number.isFinite(n) && n > 0 && n < 8.64e15 ? Math.floor(n) : NaN;
}

export function whereaboutsRoutes(router: Router): void {
  router.add("GET", "/api/whereabouts", (_req, { url }) => {
    const c = getCtx();
    const f = parseBound(url.searchParams.get("from"), false);
    const t = parseBound(url.searchParams.get("to"), true);
    if (Number.isNaN(f) || Number.isNaN(t)) return fail(400, "bad_range");
    const from = f ?? startOfDate(dateOf(c.now(), c.tz));
    const to = t ?? from + 2 * 86_400_000;
    if (to <= from) return fail(400, "bad_range");
    if (to - from > 31 * 86_400_000) return fail(400, "range_too_long");
    return json({ from, to, segments: whereabouts(from, to) });
  });
}
