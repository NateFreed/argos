// Shared state and small helpers for the core data layer (events, tasks, threads, board, tiles,
// search, briefs, stats, settings). registerCore() sets the context once; modules read it.

import type { Database } from "bun:sqlite";
import { localToUtc, utcToLocal } from "../calendar/tz";
import { hubTimeZone } from "../notify/quiet";

export type CoreCtx = { db: Database; now: () => number; tz: string; /** Set when a test or the caller pinned the zone; jobs then use it instead of following the hub zone. */ fixedTz?: string; log: (m: string) => void };

let ctx: CoreCtx | null = null;

export function setCtx(c: CoreCtx | null): void { ctx = c; }
export function tryCtx(): CoreCtx | null { return ctx; }
export function getCtx(): CoreCtx {
  if (!ctx) throw new Error("core_not_ready: call registerCore(app, db) first");
  return ctx;
}
export const defaultTz = (): string => hubTimeZone();

const p2 = (n: number) => String(n).padStart(2, "0");

/** YYYY-MM-DD of an instant in the hub time zone. */
export function dateOf(ms: number, tz = getCtx().tz): string {
  const l = utcToLocal(ms, tz);
  return `${l.y}-${p2(l.m)}-${p2(l.d)}`;
}
export function todayDate(): string { const c = getCtx(); return dateOf(c.now(), c.tz); }

export function validDate(s: unknown): s is string {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}
export function validTime(s: unknown): s is string {
  return typeof s === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
}
/** UTC ms of local midnight starting `date` in the hub zone. */
export function startOfDate(date: string, tz = getCtx().tz): number {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return localToUtc({ y, m, d, h: 0, mi: 0, s: 0 }, tz);
}
export function addDays(date: string, n: number): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${p2(t.getUTCMonth() + 1)}-${p2(t.getUTCDate())}`;
}

const ONE_LINE = /[\p{Cc}\p{Cf}\u2028\u2029]+/gu;
const MULTI = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;

/** Strips control characters (keeping line breaks when multiline); trims; caps length. */
export function cleanText(v: unknown, max: number, multiline = false): string {
  let s = String(v ?? "");
  if (multiline) s = s.replace(/\r\n?/g, "\n").replace(MULTI, c => (c === "\n" || c === "\t" ? c : ""));
  else s = s.replace(ONE_LINE, " ");
  return s.trim().slice(0, max);
}
