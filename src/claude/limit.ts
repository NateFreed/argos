// Claude's plan limits (the 5-hour window and the weekly one) are the owner's, shared by every Claude run on
// the hub. When a run hits one, the hub remembers when it lifts. Builder agents and the sector leads
// hold their work until then and carry on by themselves, instead of failing and waiting for a nudge.
// Saved in jobs_state (with the leads' waiting messages), so a hub restart during the limit keeps both.

import { isIanaZone, localToUtc, spokenDay, spokenTime, utcToLocal } from "../calendar/tz";
import { getCtx } from "../core/ctx";
import type { PlanLimits } from "./run";

/** marginMs: how long after the reset time to try again (the time is only to the minute).
    fallbackMs: when to try again if the reset time can't be found, doubling each time it still
    fails that way (5, 10, 20, 40, then every 60 minutes) so an unknown limit isn't probed every few minutes. */
export const limitTuning = { marginMs: 60_000, fallbackMs: 5 * 60_000, fallbackMaxMs: 60 * 60_000 };
type Saved = { until: number; fallbacks: number; waiting: Record<string, number[]> };
const KEY = "claude_limit";
let st: Saved = { until: 0, fallbacks: 0, waiting: {} };
let loaded = false, useDb = true;

function db() {
  if (!useDb) return null;
  try {
    const d = getCtx().db;
    d.exec("CREATE TABLE IF NOT EXISTS jobs_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    return d;
  } catch { return null; }   // no core yet (unit tests): memory only
}
function state(): Saved {
  if (!loaded) {
    loaded = true;
    try {
      const row = db()?.query("SELECT value FROM jobs_state WHERE key = $k").get({ k: KEY }) as { value: string } | null;
      if (row) { const v = JSON.parse(row.value); st = { until: Number(v.until) || 0, fallbacks: Number(v.fallbacks) || 0, waiting: v.waiting && typeof v.waiting === "object" ? v.waiting : {} }; }
    } catch {}
  }
  return st;
}
function save(): void {
  try { db()?.query("INSERT INTO jobs_state (key, value) VALUES ($k, $v) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run({ k: KEY, v: JSON.stringify(st) }); } catch {}
}

export function isLimitError(error: string | undefined): boolean {
  return !!error && /\brate_limit\b|hit your [\w-]+ limit|usage limit|out of (?:extra )?usage|limit reached/i.test(error);
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const localZone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; } };

/** When a run that hit the limit can try again (ms): the reset time of an exhausted window in the run's
    rate_limit_event, else the one in its message ("resets 6:20pm (America/New_York)", "resets Dec 12, 3pm",
    "usage limit reached|1796868000"); null when neither says. */
export function limitResetAt(error: string, limits: PlanLimits | undefined, now: number, tz?: string): number | null {
  const spent = Object.values(limits ?? {}).filter(w => w && w.used >= 1 && w.resetsAt).map(w => w!.resetsAt! * 1000);
  if (spent.length && Math.max(...spent) > now) return Math.max(...spent);
  const epoch = /\|\s*(\d{10})\b/.exec(error);
  if (epoch && Number(epoch[1]) * 1000 > now) return Number(epoch[1]) * 1000;
  const m = /resets\s+(?:(?:on\s+)?([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\.?(?:\s*\(([^)]+)\))?/i.exec(error);
  if (m) {
    const zone = m[6] && isIanaZone(m[6]) ? m[6] : tz && isIanaZone(tz) ? tz : localZone();
    const h = (Number(m[3]) % 12) + (m[5]!.toLowerCase() === "p" ? 12 : 0), mi = Number(m[4] ?? 0);
    const today = utcToLocal(now, zone);
    const month = m[1] ? MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()) + 1 : 0;
    if (h < 24 && mi < 60 && (!m[1] || month > 0)) {
      if (month) {
        let at = localToUtc({ y: today.y, m: month, d: Number(m[2]), h, mi, s: 0 }, zone);
        if (at < now - 86_400_000) at = localToUtc({ y: today.y + 1, m: month, d: Number(m[2]), h, mi, s: 0 }, zone);
        if (at > now) return at;
      } else {
        const at = localToUtc({ y: today.y, m: today.m, d: today.d, h, mi, s: 0 }, zone);
        return at > now ? at : localToUtc({ y: today.y, m: today.m, d: today.d + 1, h, mi, s: 0 }, zone);
      }
    }
  }
  return null;
}

/** Every finished run: if it failed on the plan limit, remember (for every agent and lead) when the
    limit lifts and return that time; otherwise 0. */
export function noteLimit(r: { ok: boolean; error?: string; limitResetAt?: number }, now: number, tz?: string): number {
  const s = state();
  if (r.ok) { if (s.fallbacks) { s.fallbacks = 0; save(); } return 0; }
  if (!isLimitError(r.error)) return 0;
  let at = r.limitResetAt && r.limitResetAt > now ? r.limitResetAt : limitResetAt(r.error!, undefined, now, tz);
  if (at === null) {
    at = now + Math.min(limitTuning.fallbackMaxMs, limitTuning.fallbackMs * 2 ** s.fallbacks);
    s.fallbacks++;
  } else s.fallbacks = 0;
  s.until = Math.max(s.until, at);
  save();
  return s.until;
}

/** When the plan limit lifts, while a run has hit it; 0 when Claude can run. */
export function limitedUntil(now: number): number { const u = state().until; return u > now ? u : 0; }

/** How long to wait before trying again: to the reset, plus the margin. */
export function limitWait(now: number): number { const u = state().until; return u > now ? u - now + limitTuning.marginMs : 0; }

/** A lead's messages that wait for the reset (message ids), kept across hub restarts. */
export function waitingFor(lead: string): number[] { return [...(state().waiting[lead] ?? [])]; }
export function setWaiting(lead: string, ids: number[]): void {
  const s = state(), had = (s.waiting[lead] ?? []).join(",");
  if (ids.length) s.waiting[lead] = ids; else delete s.waiting[lead];
  if (had !== ids.join(",")) save();
}

/** "6:20 pm", or "tomorrow at 6:20 pm" / "Friday at 3 pm" when it isn't today. */
export function limitWhen(at: number, now: number, tz: string): string {
  const day = spokenDay(at, now, tz);
  return day === "today" ? spokenTime(at, tz) : `${day} at ${spokenTime(at, tz)}`;
}

/** Forget what's in memory (the next read loads the saved state, like a restart); db: false keeps it out of the db. */
export function resetLimitForTests(o: { db?: boolean } = {}): void { st = { until: 0, fallbacks: 0, waiting: {} }; loaded = false; useDb = o.db ?? true; }
