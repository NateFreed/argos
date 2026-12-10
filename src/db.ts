// The hub's SQLite database (bun:sqlite). Step 1 holds only push subscriptions.

import { Database } from "bun:sqlite";

export type Subscription = {
  id: number;
  endpoint: string;
  p256dh: string;
  auth: string;
  label: string | null;
  user_login: string | null;
  created_at: number;
  updated_at: number;
  last_sent_at: number | null;
  last_status: number | null;
  last_error: string | null;
  /** The Drop device (a browser/app install) this subscription belongs to, when it said so. */
  device_id: string | null;
};

const MIGRATIONS = [
  `CREATE TABLE push_subscriptions (
     id INTEGER PRIMARY KEY,
     endpoint TEXT NOT NULL UNIQUE,   -- the push service URL for one browser on one device
     p256dh TEXT NOT NULL,            -- the browser's public key (base64url)
     auth TEXT NOT NULL,              -- the browser's auth secret (base64url)
     label TEXT,                      -- e.g. "iPhone, Home Screen app"
     user_login TEXT,                 -- Tailscale-User-Login, when the request came through tailscale serve
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     last_sent_at INTEGER,
     last_status INTEGER,             -- HTTP status from the push service on the last send (0 = network error)
     last_error TEXT
   )`,
  `ALTER TABLE push_subscriptions ADD COLUMN device_id TEXT`,
];

export function openDb(path: string): Database {
  const db = new Database(path, { create: true, strict: true });
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
  const { user_version } = db.query("PRAGMA user_version").get() as { user_version: number };
  for (let v = user_version; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]!);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    })();
  }
  return db;
}

export class Subscriptions {
  constructor(private db: Database) {}

  upsert(s: { endpoint: string; p256dh: string; auth: string; label: string | null; userLogin: string | null; deviceId?: string | null }, now = Date.now()): Subscription {
    return this.db
      .query(
        `INSERT INTO push_subscriptions (endpoint, p256dh, auth, label, user_login, device_id, created_at, updated_at)
         VALUES ($endpoint, $p256dh, $auth, $label, $userLogin, $deviceId, $now, $now)
         ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth,
           label = excluded.label, user_login = excluded.user_login, device_id = COALESCE(excluded.device_id, device_id), updated_at = excluded.updated_at
         RETURNING *`,
      )
      .get({ ...s, deviceId: s.deviceId ?? null, now }) as Subscription;
  }

  remove(endpoint: string): boolean {
    return this.db.query("DELETE FROM push_subscriptions WHERE endpoint = $endpoint").run({ endpoint }).changes > 0;
  }

  all(): Subscription[] {
    return this.db.query("SELECT * FROM push_subscriptions ORDER BY created_at").all() as Subscription[];
  }

  byEndpoint(endpoint: string): Subscription | null {
    return (this.db.query("SELECT * FROM push_subscriptions WHERE endpoint = $endpoint").get({ endpoint }) as Subscription) ?? null;
  }

  recordResult(endpoint: string, status: number, error: string | null, now = Date.now()): void {
    this.db
      .query("UPDATE push_subscriptions SET last_sent_at = $now, last_status = $status, last_error = $error WHERE endpoint = $endpoint")
      .run({ endpoint, status, error, now });
  }
}
