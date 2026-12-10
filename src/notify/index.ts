// notify(): the one way anything in the hub sends a notification. It applies the user's settings
// (each sector and each kind on or off, quiet hours with chosen kinds allowed through), drops
// repeats, and sends through the Web Push code from step 1. Notifications held for quiet hours are
// sent when they end. Every call is logged in notify_log.
//
// Wording (APP-DESIGN.md): one line that says who and what, useful on the Lock Screen with the app
// closed, e.g. "Priority email from Prof. Hale about the essay extension". No action buttons:
// tapping opens the app at `url`.

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { Subscriptions } from "../db";
import { sendToAll, type Fetcher, type SendResult } from "../push/send";
import type { Vapid } from "../push/vapid";
import type { Router } from "../mail/http";
import { fail, json } from "../mail/http";
import { every as defaultEvery, type Every } from "./every";
import { hubTimeZone, inQuietHours, isHHMM, isTimeZone, quietHoursEnd, type QuietHours } from "./quiet";

export { hubTimeZone };

export type NotifyKind = 'priority-email'|'deadline'|'agent-waiting'|'job-finished'|'brief-ready';
export type NotifySector = 'secretary'|'study'|'builder';
export type Notification = { sector: NotifySector; kind: NotifyKind; title: string; body: string; url?: string; dedupeKey?: string };

export const SECTORS: { id: NotifySector; label: string }[] = [
  { id: "secretary", label: "Secretary" },
  { id: "study", label: "Study" },
  { id: "builder", label: "Builder" },
];
export const KINDS: { id: NotifyKind; label: string }[] = [
  { id: "priority-email", label: "Priority email" },
  { id: "deadline", label: "A deadline coming up" },
  { id: "agent-waiting", label: "An agent waiting on you" },
  { id: "job-finished", label: "A long job finished" },
  { id: "brief-ready", label: "A brief ready" },
];
const URGENCY: Record<NotifyKind, "high" | "normal"> = {
  "priority-email": "high", deadline: "high", "agent-waiting": "high", "job-finished": "normal", "brief-ready": "normal",
};

export type NotifySettings = {
  sectors: Record<NotifySector, boolean>;
  kinds: Record<NotifyKind, boolean>;
  /** Kinds that still come through during quiet hours. */
  urgent: Record<NotifyKind, boolean>;
  quietHours: QuietHours;
  /** Play the device's notification sound. Off sends pushes marked silent (iPhone may still
      follow its own Settings › Notifications › <app> › Sounds). */
  sound: boolean;
};

export type NotifyStatus = "sent" | "failed" | "no_devices" | "held" | "off" | "sending";

const DEDUPE_KEYED_MS = 30 * 86_400_000;
const DEDUPE_UNKEYED_MS = 10 * 60_000;
const KEEP_LOG_MS = 60 * 86_400_000;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS notify_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS notify_log (
    id INTEGER PRIMARY KEY,
    sector TEXT NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    url TEXT NOT NULL,
    dedupe_key TEXT NOT NULL,
    status TEXT NOT NULL,            -- sent | failed | no_devices | held | off | sending
    created_at INTEGER NOT NULL,
    deliver_after INTEGER,           -- held: when quiet hours end
    sent_at INTEGER,
    detail TEXT                      -- per-device results, e.g. "Apple 201"
  );
  CREATE INDEX IF NOT EXISTS notify_log_dedupe ON notify_log (dedupe_key, created_at);
  CREATE INDEX IF NOT EXISTS notify_log_held ON notify_log (status, deliver_after);
`;

type PushDeps = { store: Subscriptions; vapid: () => Promise<Vapid>; fetcher: Fetcher };
export type NotifyOptions = {
  /** Defaults: a Subscriptions on the same database, VAPID keys from ~/.config/argos, fetch with a 15 s timeout. */
  push?: { store?: Subscriptions; vapid?: Vapid | (() => Promise<Vapid>); fetcher?: Fetcher };
  now?: () => number;
  log?: (m: string) => void;
  every?: Every;
  /** The time zone for the default quiet hours. */
  timeZone?: string;
};

type State = { db: Database; push: PushDeps; now: () => number; log: (m: string) => void; tz: string | null };
let state: State | null = null;


export function defaultSettings(timeZone = hubTimeZone()): NotifySettings {
  const all = <K extends string>(ids: { id: K }[], v: boolean) => Object.fromEntries(ids.map(x => [x.id, v])) as Record<K, boolean>;
  return {
    sectors: all(SECTORS, true),
    kinds: all(KINDS, true),
    urgent: all(KINDS, false),
    quietHours: { enabled: true, start: "22:00", end: "07:00", timeZone },
    sound: true,
  };
}

function lazyVapid(): () => Promise<Vapid> {
  let p: Promise<Vapid> | null = null;
  return () => (p ??= (async () => {
    const { loadConfig, loadOrCreateVapidKeys } = await import("../config");
    const { loadVapid } = await import("../push/vapid");
    const c = loadConfig();
    return loadVapid(await loadOrCreateVapidKeys(c.configDir), c.vapidSubject);
  })());
}

/** Sets up notify on the hub's database. Called by registerMail; safe to call again. */
export function initNotify(db: Database, opts: NotifyOptions = {}): void {
  db.exec(SCHEMA);
  const v = opts.push?.vapid;
  state = {
    db,
    push: {
      store: opts.push?.store ?? new Subscriptions(db),
      vapid: typeof v === "function" ? v : v ? async () => v : lazyVapid(),
      fetcher: opts.push?.fetcher ?? ((url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(15_000) } as RequestInit)),
    },
    now: opts.now ?? Date.now,
    log: opts.log ?? console.log,
    tz: opts.timeZone ?? null,   // null: follow the hub zone
  };
  (opts.every ?? defaultEvery)("notify.send-held", 60_000, flushHeld, {
    description: "Sends notifications held during quiet hours once they end", db,
  });
}

function ready(): State {
  if (!state) throw new Error("notify_not_ready: call registerMail(app, db) (or initNotify) first");
  return state;
}

export function getSettings(): NotifySettings {
  const s = ready();
  const row = s.db.query("SELECT json FROM notify_settings WHERE id = 1").get() as { json: string } | null;
  const base = defaultSettings(s.tz ?? hubTimeZone());
  if (!row) return base;
  try {
    const saved = JSON.parse(row.json) as Partial<NotifySettings> & { tzFixed?: boolean };
    // Quiet hours follow the hub's time zone unless the owner fixed one here.
    const fixed = saved.tzFixed && isTimeZone(saved.quietHours?.timeZone) ? saved.quietHours!.timeZone : base.quietHours.timeZone;
    return {
      sectors: { ...base.sectors, ...saved.sectors },
      kinds: { ...base.kinds, ...saved.kinds },
      urgent: { ...base.urgent, ...saved.urgent },
      quietHours: { ...base.quietHours, ...saved.quietHours, timeZone: fixed },
      sound: typeof saved.sound === "boolean" ? saved.sound : base.sound,
    };
  } catch {
    return base;
  }
}

function quietZoneFixed(): boolean {
  const row = ready().db.query("SELECT json FROM notify_settings WHERE id = 1").get() as { json: string } | null;
  try { return !!row && (JSON.parse(row.json) as { tzFixed?: boolean }).tzFixed === true; } catch { return false; }
}

/** Checks and applies a partial update. Returns the new settings, or an error code. */
export function updateSettings(patch: Record<string, unknown>): NotifySettings | { error: string } {
  const s = ready();
  const next = getSettings();
  let tzFixed = quietZoneFixed();
  const flags = (v: unknown, into: Record<string, boolean>, ids: { id: string }[]) => {
    if (!v || typeof v !== "object" || Array.isArray(v)) return "bad_value";
    for (const [k, b] of Object.entries(v)) {
      if (!ids.some(x => x.id === k)) return "unknown_setting";
      if (typeof b !== "boolean") return "bad_value";
      into[k] = b;
    }
    return null;
  };
  for (const [key, v] of Object.entries(patch)) {
    let err: string | null = null;
    if (key === "sectors") err = flags(v, next.sectors, SECTORS);
    else if (key === "kinds") err = flags(v, next.kinds, KINDS);
    else if (key === "urgent") err = flags(v, next.urgent, KINDS);
    else if (key === "quietHours") {
      if (!v || typeof v !== "object" || Array.isArray(v)) err = "bad_value";
      else for (const [k, x] of Object.entries(v)) {
        if (k === "enabled" && typeof x === "boolean") next.quietHours.enabled = x;
        else if ((k === "start" || k === "end") && isHHMM(x)) next.quietHours[k] = x;
        else if (k === "timeZone" && x === "auto") { tzFixed = false; next.quietHours.timeZone = s.tz ?? hubTimeZone(); }
        else if (k === "timeZone" && typeof x === "string" && x.length < 64 && isTimeZone(x)) { tzFixed = true; next.quietHours.timeZone = x; }
        else { err = ["enabled", "start", "end", "timeZone"].includes(k) ? "bad_value" : "unknown_setting"; break; }
      }
    } else if (key === "sound") {
      if (typeof v === "boolean") next.sound = v; else err = "bad_value";
    } else err = "unknown_setting";
    if (err) return { error: `${err}: ${key}` };
  }
  s.db.query("INSERT INTO notify_settings (id, json, updated_at) VALUES (1, $json, $now) ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at")
    .run({ json: JSON.stringify({ ...next, tzFixed }), now: s.now() });
  return next;
}

/** One line, no control characters, at most `max` characters. */
function clean(s: unknown, max: number): string {
  const t = String(s ?? "").replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ").replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1).trimEnd() + "…" : t;
}

/** Same-origin paths only. */
function safeUrl(u: unknown): string {
  if (typeof u !== "string" || !u.startsWith("/") || u.startsWith("//") || u.includes("\\") || u.length > 300 || /[\s\p{Cc}]/u.test(u)) return "/";
  return u;
}

type LogRow = { id: number; sector: NotifySector; kind: NotifyKind; title: string; body: string; url: string; dedupe_key: string; status: NotifyStatus };

async function deliver(s: State, row: LogRow): Promise<NotifyStatus> {
  let results: SendResult[] = [];
  let status: NotifyStatus;
  if (s.push.store.all().length === 0) status = "no_devices";
  else {
    try {
      results = await sendToAll(s.push.store, { title: row.title, body: row.body, url: row.url, tag: row.dedupe_key.slice(0, 64), ...(getSettings().sound ? {} : { silent: true }) },
        await s.push.vapid(), s.push.fetcher, { ttl: 12 * 3600, urgency: URGENCY[row.kind] });
      status = results.some(r => r.ok) ? "sent" : "failed";
    } catch (e) {
      status = "failed";
      results = [{ id: 0, label: null, service: "hub", status: 0, ok: false, removed: false, error: (e as Error).message }];
    }
  }
  const detail = results.map(r => `${r.service} ${r.status}${r.error ? ` ${r.error.slice(0, 60)}` : ""}`).join("; ") || null;
  s.db.query("UPDATE notify_log SET status = $status, sent_at = $now, detail = $detail WHERE id = $id")
    .run({ status, now: s.now(), detail, id: row.id });
  s.log(`notify #${row.id} ${row.sector}/${row.kind}: ${status}${detail ? ` (${detail})` : ""}`);
  return status;
}

/** Sends a notification if the settings allow it now; holds it for the end of quiet hours if
    not; drops it if the same dedupeKey was used in the last 30 days (or, without a key, the same
    text in the last 10 minutes). Never throws for a bad send; throws for a bad call. */
export async function notify(n: {sector:'secretary'|'study'|'builder'; kind: NotifyKind; title: string; body: string; url?: string; dedupeKey?: string}): Promise<void> {
  const s = ready();
  if (!SECTORS.some(x => x.id === n.sector)) throw new Error(`notify: unknown sector ${n.sector}`);
  if (!KINDS.some(x => x.id === n.kind)) throw new Error(`notify: unknown kind ${n.kind}`);
  const title = clean(n.title, 80) || SECTORS.find(x => x.id === n.sector)!.label;
  const body = clean(n.body, 200);
  const url = safeUrl(n.url);
  const keyed = typeof n.dedupeKey === "string" && n.dedupeKey.length > 0;
  const key = keyed
    ? `k:${n.dedupeKey!.slice(0, 200)}`
    : `h:${createHash("sha256").update(`${n.sector}\n${n.kind}\n${title}\n${body}`).digest("hex").slice(0, 32)}`;
  const now = s.now();
  // Check and insert with no await in between, so two calls with one key can't both get through.
  const seen = s.db.query("SELECT 1 FROM notify_log WHERE dedupe_key = $key AND created_at > $since LIMIT 1")
    .get({ key, since: now - (keyed ? DEDUPE_KEYED_MS : DEDUPE_UNKEYED_MS) });
  if (seen) return;
  const settings = getSettings();
  let status: NotifyStatus = "sending";
  let deliverAfter: number | null = null;
  if (!settings.sectors[n.sector] || !settings.kinds[n.kind]) status = "off";
  else if (!settings.urgent[n.kind] && inQuietHours(now, settings.quietHours)) {
    status = "held";
    deliverAfter = quietHoursEnd(now, settings.quietHours);
  }
  const row = s.db.query(
    `INSERT INTO notify_log (sector, kind, title, body, url, dedupe_key, status, created_at, deliver_after)
     VALUES ($sector, $kind, $title, $body, $url, $key, $status, $now, $deliverAfter) RETURNING *`,
  ).get({ sector: n.sector, kind: n.kind, title, body, url, key, status, now, deliverAfter }) as LogRow;
  if (status === "sending") await deliver(s, row);
  else s.log(`notify #${row.id} ${n.sector}/${n.kind}: ${status}${deliverAfter ? ` until ${new Date(deliverAfter).toISOString()}` : ""}`);
}

/** Pushes one notification to the subscriptions of one device (a deliberate send by the owner, so quiet hours
    and the kind switches don't apply). Returns how many devices accepted it; 0 when the device has no
    subscription. Never throws for a bad send. */
export async function notifyDevice(deviceId: string, n: { title: string; body: string; url?: string; tag?: string }): Promise<number> {
  const s = ready();
  if (!s.push.store.all().some(x => x.device_id === deviceId)) return 0;
  try {
    const results = await sendToAll(s.push.store, { title: clean(n.title, 80) || "Drop", body: clean(n.body, 200), url: safeUrl(n.url), tag: n.tag?.slice(0, 64), ...(getSettings().sound ? {} : { silent: true }) },
      await s.push.vapid(), s.push.fetcher, { ttl: 12 * 3600, urgency: "high" }, x => x.device_id === deviceId);
    s.log(`notify device ${deviceId.slice(0, 6)}: ${results.map(r => `${r.service} ${r.status}`).join("; ")}`);
    return results.filter(r => r.ok).length;
  } catch (e) { s.log(`notify device failed: ${(e as Error).message}`); return 0; }
}

let flushing: Promise<void> | null = null;

/** Sends what quiet hours held back, once they're over (or once the kind is marked urgent).
    Runs every minute and after each settings change. */
export function flushHeld(): Promise<void> {
  // .finally runs on a later tick, so `flushing` is always set before it's cleared.
  return (flushing ??= sendHeld().finally(() => { flushing = null; }));
}

async function sendHeld(): Promise<void> {
  const s = ready();
  const settings = getSettings();
  const now = s.now();
  const held = s.db.query("SELECT * FROM notify_log WHERE status = 'held' ORDER BY id").all() as LogRow[];
  for (const row of held) {
    if (!settings.sectors[row.sector] || !settings.kinds[row.kind]) {
      s.db.query("UPDATE notify_log SET status = 'off' WHERE id = $id").run({ id: row.id });
      continue;
    }
    if (!settings.urgent[row.kind] && inQuietHours(now, settings.quietHours)) {
      s.db.query("UPDATE notify_log SET deliver_after = $t WHERE id = $id").run({ t: quietHoursEnd(now, settings.quietHours), id: row.id });
      continue;
    }
    await deliver(s, row);
  }
  s.db.query("DELETE FROM notify_log WHERE created_at < $before AND status != 'held'").run({ before: now - KEEP_LOG_MS });
}

/** GET/PUT /api/settings/notifications. */
export function notifyRoutes(router: Router): void {
  const view = () => {
    const s = ready();
    const settings = getSettings();
    const now = s.now();
    const quiet = inQuietHours(now, settings.quietHours);
    const held = (s.db.query("SELECT count(*) AS n FROM notify_log WHERE status = 'held'").get() as { n: number }).n;
    return {
      settings,
      sectors: SECTORS,
      kinds: KINDS,
      now: { quiet, ...(quiet ? { quietUntil: quietHoursEnd(now, settings.quietHours) } : {}), held },
    };
  };
  router.add("GET", "/api/settings/notifications", () => json(view()));
  router.add("PUT", "/api/settings/notifications", async (_req, { body }) => {
    const r = updateSettings(body);
    if ("error" in r) return fail(400, r.error);
    await flushHeld();
    return json(view());
  });
}

/** Tests: forget the module state. */
export function resetNotifyForTests(): void {
  state = null;
  flushing = null;
}
