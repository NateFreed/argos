// Learned pace: minutes per unit, kept per (course, kind, book or author) as a running estimate
// with an uncertainty. It starts from a default for the kind; timers and quick confirmations
// move it; a rate the owner types in replaces the starting point and learning resumes from there.
// Estimates are ranges until the estimate is tight.

import type { Database } from "bun:sqlite";

export type KindInfo = { id: string; label: string; unit: string; units: string; rate: number };
export const KINDS: KindInfo[] = [
  { id: "dense", label: "Dense philosophy", unit: "page", units: "pages", rate: 3.0 },
  { id: "textbook", label: "Textbook", unit: "page", units: "pages", rate: 2.0 },
  { id: "articles", label: "Articles and packets", unit: "page", units: "pages", rate: 1.6 },
  { id: "fiction", label: "Fiction", unit: "page", units: "pages", rate: 1.3 },
  { id: "problems", label: "Problem sets", unit: "problem", units: "problems", rate: 7 },
  { id: "essay", label: "Essay writing", unit: "word", units: "words", rate: 0.12 },
  { id: "flashcards", label: "Flashcards", unit: "card", units: "cards", rate: 0.35 },
];
export const kindInfo = (id: string): KindInfo => KINDS.find(k => k.id === id) ?? KINDS[1]!;

/** Maps whatever a task says its kind is onto one of ours. */
export function normalizeKind(raw: string | null | undefined, title = ""): string {
  const s = `${raw ?? ""}`.toLowerCase();
  const direct = KINDS.find(k => k.id === s);
  if (direct) return direct.id;
  const hay = s || title.toLowerCase();
  if (/dense|philosoph|plato|aristotle|locke|hobbes|kant|primary/.test(hay)) return "dense";
  if (/flash|card|anki/.test(hay)) return "flashcards";
  if (/problem|pset|homework|exercise|worksheet/.test(hay)) return "problems";
  if (/essay|writing|draft|paper/.test(hay)) return "essay";
  if (/fiction|novel|story|stories/.test(hay)) return "fiction";
  if (/article|packet|paper reading|journal/.test(hay)) return "articles";
  return "textbook";
}

const W0 = 2, W0_SET = 3, REL_SD = 0.25, TIGHT = 0.08, MIN_TIGHT_N = 4, KEEP = 30;

export type PaceEstimate = {
  course: string; kind: string; key: string;
  rate: number; low: number; high: number; n: number;
  basedOn: "key" | "course" | "default"; userSet: boolean; tight: boolean; defaultRate: number;
};

export class Pace {
  constructor(private db: Database) {}

  private obs(course: string, kind: string, key?: string): { r: number; at: number }[] {
    const rows = key === undefined
      ? this.db.query(`SELECT minutes, units, created_at FROM study_sessions WHERE course = $course AND kind = $kind AND units > 0 ORDER BY created_at DESC LIMIT ${KEEP}`).all({ course, kind })
      : this.db.query(`SELECT minutes, units, created_at FROM study_sessions WHERE course = $course AND kind = $kind AND wkey = $key COLLATE NOCASE AND units > 0 ORDER BY created_at DESC LIMIT ${KEEP}`).all({ course, kind, key });
    return (rows as { minutes: number; units: number; created_at: number }[]).map(x => ({ r: x.minutes / x.units, at: x.created_at }));
  }

  private setRow(course: string, kind: string, key: string) {
    return this.db.query(`SELECT rate, set_at FROM study_pace_set WHERE course = $course AND kind = $kind AND wkey = $key COLLATE NOCASE`)
      .get({ course, kind, key }) as { rate: number; set_at: number } | null;
  }

  estimate(course: string | null, kindRaw: string | null, key: string): PaceEstimate {
    const kind = normalizeKind(kindRaw, key);
    const c = course ?? "";
    const def = kindInfo(kind).rate;
    const set = this.setRow(c, kind, key);
    let prior = def, w0 = W0, basedOn: PaceEstimate["basedOn"] = "default";
    let obs = this.obs(c, kind, key);
    if (set) { prior = set.rate; w0 = W0_SET; obs = obs.filter(o => o.at >= set.set_at); basedOn = "key"; }
    else {
      const wider = this.obs(c, kind);
      if (wider.length >= 2) { prior = wider.reduce((a, o) => a + o.r, 0) / wider.length; basedOn = "course"; }
    }
    if (obs.length && !set) basedOn = "key";
    const n = obs.length;
    const sum = obs.reduce((a, o) => a + o.r, 0);
    const mean = (w0 * prior + sum) / (w0 + n);
    const ss = obs.reduce((a, o) => a + (o.r - mean) ** 2, 0);
    const sd = Math.sqrt((w0 * (REL_SD * prior) ** 2 + ss) / (w0 + n));
    const half = 1.5 * sd / Math.sqrt(w0 + n);
    const tight = n >= MIN_TIGHT_N && half / mean <= TIGHT;
    return { course: c, kind, key, rate: mean, low: tight ? mean : Math.max(mean - half, mean * 0.4), high: tight ? mean : mean + half,
      n, basedOn, userSet: !!set, tight, defaultRate: def };
  }

  record(s: { taskId?: number | null; course: string | null; kind: string | null; key: string; minutes: number; units: number; source: "timer" | "confirmed" | "adjusted"; blockId?: number | null }, now = Date.now()): void {
    if (!(s.minutes > 0) || !(s.units > 0)) return;
    this.db.query(`INSERT INTO study_sessions (task_id, course, kind, wkey, minutes, units, source, block_id, created_at)
                   VALUES ($taskId, $course, $kind, $key, $minutes, $units, $source, $blockId, $now)`)
      .run({ taskId: s.taskId ?? null, course: s.course ?? "", kind: normalizeKind(s.kind, s.key), key: s.key, minutes: s.minutes, units: s.units, source: s.source, blockId: s.blockId ?? null, now });
  }

  setRate(course: string, kindRaw: string, key: string, rate: number, now = Date.now()): void {
    const kind = normalizeKind(kindRaw);
    this.db.query(`INSERT INTO study_pace_set (course, kind, wkey, rate, set_at) VALUES ($course, $kind, $key, $rate, $now)
                   ON CONFLICT(course, kind, wkey) DO UPDATE SET rate = excluded.rate, set_at = excluded.set_at`).run({ course, kind, key, rate, now });
  }
  clearRate(course: string, kindRaw: string, key: string): void {
    this.db.query(`DELETE FROM study_pace_set WHERE course = $course AND kind = $kind AND wkey = $key COLLATE NOCASE`).run({ course, kind: normalizeKind(kindRaw), key });
  }

  /** Every (course, kind, key) that has sessions or a typed-in rate, with its current estimate. */
  rows(): PaceEstimate[] {
    const keys = this.db.query(`SELECT DISTINCT course, kind, wkey FROM study_sessions UNION SELECT course, kind, wkey FROM study_pace_set`).all() as { course: string; kind: string; wkey: string }[];
    return keys.map(k => this.estimate(k.course, k.kind, k.wkey)).sort((a, b) => a.kind.localeCompare(b.kind) || a.key.localeCompare(b.key));
  }
}

const ceil5 = (m: number) => Math.max(5, Math.ceil(m / 5) * 5);
const round5 = (m: number) => Math.max(5, Math.round(m / 5) * 5);

/** Minutes for `units` as a range rounded to 5; low = high once the estimate is tight. */
export function minutesFor(e: PaceEstimate, units: number): { low: number; mid: number; high: number; range: boolean } {
  const mid = round5(units * e.rate);
  if (e.tight) return { low: mid, mid, high: mid, range: false };
  const low = Math.min(mid, round5(units * e.low)), high = Math.max(mid, ceil5(units * e.high));
  return { low, mid, high, range: high > low };
}
