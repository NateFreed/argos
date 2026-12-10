// The hub's one time zone. Everything on the server that needs "what time is it for the owner" reads
// hubTimeZone(). It is either fixed by the owner (Settings › Time) or "auto": the zone of the device
// they used last, as each install reports it when it says hello (POST /api/drop/devices).
// Nothing known yet (or no Automatic): HUB_TZ, else the box's own zone, else America/Chicago.

import type { Database } from "bun:sqlite";
import { publish } from "./events";

export const FALLBACK_TZ = "America/Chicago";
/** A phone seen this recently wins over a more recent hello from a computer left open somewhere. */
export const PHONE_WINDOW_MS = 12 * 3_600_000;
/** Devices that haven't been seen for this long say nothing about where the owner is. */
const STALE_MS = 14 * 86_400_000;

export function isTimeZone(tz: unknown): tz is string {
  if (typeof tz !== "string" || !tz || tz.length > 64) return false;
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; }
}

export type ZoneSource = "fixed" | "device" | "fallback";
type Dev = { id: string; client: string | null; name: string | null; tz: string; seen_at: number };
type Listener = (zone: string, from: string) => void;

let db: Database | null = null;
let now: () => number = Date.now;
let log: (m: string) => void = m => console.log(m);
let mode = "auto";            // "auto" or an IANA name
let adopted: string | null = null;
let adoptedFrom: Dev | null = null;
const listeners = new Set<Listener>();

const systemZone = (): string | null => { try { const z = Intl.DateTimeFormat().resolvedOptions().timeZone; return isTimeZone(z) && z !== "UTC" && z !== "Etc/UTC" ? z : null; } catch { return null; } };
const fallback = (env: Record<string, string | undefined>) => (isTimeZone(env.HUB_TZ) ? env.HUB_TZ : systemZone() ?? FALLBACK_TZ);

/** The zone the hub works in right now. Pass an env to get the pure HUB_TZ/default answer (tests). */
export function hubTimeZone(env: Record<string, string | undefined> = process.env): string {
  if (env !== process.env) return fallback(env);
  if (mode !== "auto") return mode;
  return adopted ?? fallback(env);
}

/** Called after the zone changes (not at start-up). */
export function onZoneChange(fn: Listener): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

const isPhone = (client: string | null) => !!client && /iphone/i.test(client);

/** Which device's zone to follow: a phone seen in the last 12 h, else the most recently seen device. */
export function pickDevice(devs: Dev[], at: number): Dev | null {
  const live = devs.filter(d => isTimeZone(d.tz) && at - d.seen_at < STALE_MS);
  const phones = live.filter(d => isPhone(d.client) && at - d.seen_at < PHONE_WINDOW_MS);
  const pool = phones.length ? phones : live;
  return pool.sort((a, b) => b.seen_at - a.seen_at)[0] ?? null;
}

function devices(): Dev[] {
  return db ? db.query("SELECT id, client, name, tz, seen_at FROM hub_zone_devices").all() as Dev[] : [];
}

function setState(key: string, value: string) {
  db?.query("INSERT INTO hub_zone_state (key, value) VALUES ($k, $v) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run({ k: key, v: value });
}

/** Sets up the zone on the hub's database and reads what was saved. Safe to call again. */
export function initHubZone(d: Database, o: { now?: () => number; log?: (m: string) => void } = {}): void {
  db = d; now = o.now ?? Date.now; log = o.log ?? (m => console.log(m));
  d.exec(`
    CREATE TABLE IF NOT EXISTS hub_zone_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS hub_zone_devices (id TEXT PRIMARY KEY, client TEXT, name TEXT, tz TEXT NOT NULL, seen_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS hub_zone_log (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, from_zone TEXT, to_zone TEXT NOT NULL, why TEXT NOT NULL);`);
  const get = (k: string) => (d.query("SELECT value FROM hub_zone_state WHERE key = $k").get({ k }) as { value: string } | null)?.value ?? null;
  const m = get("mode");
  mode = m && m !== "auto" && isTimeZone(m) ? m : "auto";
  const a = get("adopted");
  adopted = isTimeZone(a) ? a : null;
  adoptedFrom = null;
  if (mode === "auto") evaluate(false);
}

/** Tests: forget everything. */
export function resetHubZone(): void {
  db = null; now = Date.now; log = m => console.log(m); mode = "auto"; adopted = null; adoptedFrom = null; listeners.clear();
}

function changed(from: string, to: string, why: string) {
  if (from === to) return;
  log(`time zone: ${from} -> ${to} (${why})`);
  db?.query("INSERT INTO hub_zone_log (at, from_zone, to_zone, why) VALUES ($at, $from, $to, $why)").run({ at: now(), from, to, why });
  db?.query("DELETE FROM hub_zone_log WHERE id NOT IN (SELECT id FROM hub_zone_log ORDER BY id DESC LIMIT 200)").run();
  for (const l of [...listeners]) { try { l(to, from); } catch (e) { log(`time zone: listener failed: ${(e as Error).message}`); } }
  publish("settings");
}

/** Re-reads the devices and adopts the zone of the one to follow. Only in Automatic. */
function evaluate(announce: boolean) {
  if (mode !== "auto") return;
  const before = hubTimeZone();
  const pick = pickDevice(devices(), now());
  if (!pick) return;   // nobody has said: keep what we had
  adoptedFrom = pick;
  if (adopted !== pick.tz) { adopted = pick.tz; setState("adopted", pick.tz); }
  if (announce) changed(before, hubTimeZone(), `${pick.name || pick.client || "a device"} said so`);
}

/** An install says hello with its zone. Returns true if the hub's zone changed. */
export function reportDeviceZone(r: { id: string; client?: string | null; name?: string | null; tz: unknown }): boolean {
  if (!db || !isTimeZone(r.tz)) return false;
  db.query(`INSERT INTO hub_zone_devices (id, client, name, tz, seen_at) VALUES ($id, $client, $name, $tz, $at)
    ON CONFLICT(id) DO UPDATE SET client = excluded.client, name = excluded.name, tz = excluded.tz, seen_at = excluded.seen_at`)
    .run({ id: r.id, client: r.client ?? null, name: r.name ?? null, tz: r.tz, at: now() });
  const before = hubTimeZone();
  evaluate(true);
  return hubTimeZone() !== before;
}

export type ZoneStatus = {
  /** "auto" or the fixed IANA name. */
  mode: string;
  zone: string;
  source: ZoneSource;
  /** Automatic: the device the zone came from. */
  device: string | null;
  /** Local time in the zone, "3:42 PM". */
  time: string;
  now: number;
  recent: { at: number; from: string | null; to: string; why: string }[];
};

export function zoneStatus(): ZoneStatus {
  const zone = hubTimeZone();
  const source: ZoneSource = mode !== "auto" ? "fixed" : adopted ? "device" : "fallback";
  const t = now();
  const time = new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", minute: "2-digit" }).format(new Date(t));
  const recent = db ? (db.query("SELECT at, from_zone AS 'from', to_zone AS 'to', why FROM hub_zone_log ORDER BY id DESC LIMIT 5").all() as ZoneStatus["recent"]) : [];
  return { mode, zone, source, device: source === "device" ? adoptedFrom?.name || adoptedFrom?.client || null : null, time, now: t, recent };
}

/** "auto" or an IANA name. Returns the new status, or an error code. */
export function setZoneMode(v: unknown): ZoneStatus | { error: string } {
  if (v !== "auto" && !isTimeZone(v)) return { error: "bad_time_zone" };
  const before = hubTimeZone();
  mode = v as string;
  setState("mode", mode);
  if (mode === "auto") evaluate(false);
  changed(before, hubTimeZone(), mode === "auto" ? "Automatic" : "chosen in Settings");
  if (before === hubTimeZone()) publish("settings");
  return zoneStatus();
}
