// Time-zone arithmetic with the system's tz database (Intl), so nothing depends on the
// VTIMEZONE blocks a feed happens to include. All stored times are UTC milliseconds.

export const DEFAULT_TZ = "America/Chicago";

export type LocalParts = { y: number; m: number; d: number; h: number; mi: number; s: number };

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", weekday: "short",
    });
    formatters.set(tz, f);
  }
  return f;
}

/** True if Intl knows this IANA zone name. */
export function isIanaZone(tz: string): boolean {
  try { formatter(tz); return true; } catch { return false; }
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** The wall-clock reading in `tz` at a UTC instant. `wd` is 0 = Sunday. */
export function utcToLocal(ms: number, tz: string): LocalParts & { wd: number } {
  const out: Record<string, string> = {};
  for (const p of formatter(tz).formatToParts(new Date(ms))) out[p.type] = p.value;
  return {
    y: Number(out.year), m: Number(out.month), d: Number(out.day),
    h: Number(out.hour), mi: Number(out.minute), s: Number(out.second),
    wd: WEEKDAYS.indexOf(out.weekday ?? ""),
  };
}

/** Local minus UTC, in ms, at a UTC instant. */
function offsetAt(ms: number, tz: string): number {
  const p = utcToLocal(ms, tz);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000;
}

/** The UTC instant of a wall-clock time in `tz`. RFC 5545 §3.3.5 rules for the DST edges:
    an ambiguous time (the repeated hour in autumn) is the first one; a time in the spring
    gap is moved forward by the gap's length (2:30 becomes 3:30). */
export function localToUtc(p: LocalParts, tz: string): number {
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s);
  const before = offsetAt(asUtc - 86_400_000, tz);
  const after = offsetAt(asUtc + 86_400_000, tz);
  const valid = [before, after].filter(o => offsetAt(asUtc - o, tz) === o).map(o => asUtc - o);
  if (valid.length) return Math.min(...valid);
  return asUtc - before;
}

export function pad(n: number, w = 2): string {
  return String(n).padStart(w, "0");
}

/** "2027-01-04" in `tz` for a UTC instant. */
export function localDate(ms: number, tz: string): string {
  const p = utcToLocal(ms, tz);
  return `${p.y}-${pad(p.m)}-${pad(p.d)}`;
}

/** "2027-01-04T10:00:00-06:00": the instant written in `tz`'s wall clock with its offset. */
export function isoInZone(ms: number, tz: string): string {
  const p = utcToLocal(ms, tz);
  const off = Math.round(offsetAt(ms, tz) / 60_000);
  const sign = off < 0 ? "-" : "+";
  const a = Math.abs(off);
  return `${p.y}-${pad(p.m)}-${pad(p.d)}T${pad(p.h)}:${pad(p.mi)}:${pad(p.s)}${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}

export function parseDate(s: string): { y: number; m: number; d: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const t = new Date(Date.UTC(y, mo - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) return null;
  return { y, m: mo, d };
}

/** Midnight at the start of a local date, as UTC ms. */
export function startOfLocalDay(date: string, tz: string): number {
  const p = parseDate(date);
  if (!p) throw new Error(`bad date ${date}`);
  return localToUtc({ ...p, h: 0, mi: 0, s: 0 }, tz);
}

/** Adds whole days to a "YYYY-MM-DD" date. */
export function addDays(date: string, n: number): string {
  const p = parseDate(date);
  if (!p) throw new Error(`bad date ${date}`);
  const t = new Date(Date.UTC(p.y, p.m - 1, p.d + n));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

/** "11:59 pm", "5 pm", "12:30 am": how a person says a time. */
export function spokenTime(ms: number, tz: string): string {
  const p = utcToLocal(ms, tz);
  const h12 = p.h % 12 === 0 ? 12 : p.h % 12;
  const ampm = p.h < 12 ? "am" : "pm";
  return p.mi === 0 ? `${h12} ${ampm}` : `${h12}:${pad(p.mi)} ${ampm}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** "today", "tomorrow", "Friday" (within a week) or "Jan 12", relative to `nowMs`. */
export function spokenDay(ms: number, nowMs: number, tz: string): string {
  const day = localDate(ms, tz), today = localDate(nowMs, tz);
  if (day === today) return "today";
  if (day === addDays(today, 1)) return "tomorrow";
  const p = utcToLocal(ms, tz);
  for (let i = 2; i < 7; i++) if (day === addDays(today, i)) return DAYS[p.wd]!;
  return `${MONTHS[p.m - 1]} ${p.d}`;
}

const SHORT_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** "Thu Jan 14": an absolute day, for notices that may be read days later. */
export function shortDate(ms: number, tz: string): string {
  const p = utcToLocal(ms, tz);
  return `${SHORT_DAYS[p.wd]} ${MONTHS[p.m - 1]} ${p.d}`;
}

/** "Thu Jan 14, 3 pm", or "Thu Jan 14" for an all-day event. */
export function shortWhen(ms: number, allDay: boolean, tz: string): string {
  return allDay ? shortDate(ms, tz) : `${shortDate(ms, tz)}, ${spokenTime(ms, tz)}`;
}
