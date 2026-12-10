// Quiet hours: a daily window in the user's time zone (it may cross midnight, e.g. 22:00-07:00).

import { hubTimeZone, isTimeZone } from "../hubtz";

export type QuietHours = { enabled: boolean; start: string; end: string; timeZone: string };

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const formatters = new Map<string, Intl.DateTimeFormat>();

// The hub's zone lives in ../hubtz (Automatic follows the owner's device; HUB_TZ is the fallback).
export { hubTimeZone, isTimeZone };

export function isHHMM(s: unknown): s is string {
  return typeof s === "string" && HHMM.test(s);
}

const toMin = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** Minutes since local midnight at instant t in the time zone. */
export function localMinutes(t: number, timeZone: string): number {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    formatters.set(timeZone, f);
  }
  let h = 0, m = 0;
  for (const p of f.formatToParts(new Date(t))) {
    if (p.type === "hour") h = Number(p.value) % 24;
    else if (p.type === "minute") m = Number(p.value);
  }
  return h * 60 + m;
}

export function inQuietHours(t: number, q: QuietHours): boolean {
  if (!q.enabled) return false;
  const s = toMin(q.start), e = toMin(q.end);
  if (s === e) return false;
  const m = localMinutes(t, q.timeZone);
  return s < e ? m >= s && m < e : m >= s || m < e;
}

/** The first instant at or after t that is outside quiet hours. Steps a minute at a time,
    which copes with DST changes without any calendar arithmetic. */
export function quietHoursEnd(t: number, q: QuietHours): number {
  if (!inQuietHours(t, q)) return t;
  const start = Math.ceil(t / 60_000) * 60_000;
  for (let i = 0; i <= 25 * 60; i++) {
    const x = start + i * 60_000;
    if (!inQuietHours(x, q)) return x;
  }
  return t + 24 * 3_600_000;
}
