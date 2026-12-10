// Shared set-up for the calendar tests. Every fixture here is made up.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app";
import { registerCalendar, type CalendarOptions } from "../src/calendar/index";
import type { Notice } from "../src/calendar/reminders";
import { openDb, Subscriptions } from "../src/db";
import { Scheduler } from "../src/jobs/index";
import { generateVapidKeys, loadVapid } from "../src/push/vapid";

export const ORIGIN = "https://argos.example.ts.net";
export const TZ = "America/Chicago";

/** RFC 5545 text from lines. */
export const ics = (...lines: string[]) => lines.join("\r\n") + "\r\n";

export const VTZ_CHICAGO = [
  "BEGIN:VTIMEZONE", "TZID:America/Chicago",
  "BEGIN:STANDARD", "DTSTART:20261101T020000", "TZOFFSETFROM:-0500", "TZOFFSETTO:-0600", "TZNAME:CST", "END:STANDARD",
  "BEGIN:DAYLIGHT", "DTSTART:20270314T020000", "TZOFFSETFROM:-0600", "TZOFFSETTO:-0500", "TZNAME:CDT", "END:DAYLIGHT",
  "END:VTIMEZONE",
];

export function vevent(fields: Record<string, string>): string[] {
  return ["BEGIN:VEVENT", ...Object.entries(fields).map(([k, v]) => `${k}${k.includes(";") ? "" : ":"}${v}`), "END:VEVENT"];
}

export async function makeCal(over: Partial<CalendarOptions> & { nowMs?: number } = {}) {
  const db = openDb(":memory:");
  const vapid = await loadVapid(await generateVapidKeys(), ORIGIN);
  const logs: string[] = [];
  const app = createApp({
    store: new Subscriptions(db), vapid, fetcher: async () => new Response(null, { status: 201 }),
    publicDir: join(import.meta.dir, "..", "public"), boxName: "Argos", log: m => logs.push(m), later: () => {},
  });
  const clock = { now: over.nowMs ?? Date.parse("2027-01-10T18:00:00Z") };
  const notices: Notice[] = [];
  const scheduler = new Scheduler({ now: () => clock.now, log: m => logs.push(m) });
  const configDir = mkdtempSync(join(tmpdir(), "cal-test-"));
  const cal = registerCalendar(app, db, {
    configDir, tz: TZ, box: "box", origin: ORIGIN, now: () => clock.now, log: m => logs.push(m),
    chat: null, notify: async n => { notices.push(n); return "notify"; }, jobs: false, scheduler,
    run: async () => ({ code: 1, stdout: "", stderr: "not in tests" }),
    feeds: () => ({ feeds: [], problems: [] }), deadlinesScript: null,
    fetch: async () => new Response("", { status: 500 }),
    ...over,
  });
  const get = (path: string, headers: Record<string, string> = {}) =>
    app.handle(new Request(`http://127.0.0.1:11500${path}`, { headers: { Host: "argos.example.ts.net", ...headers } }));
  const post = (path: string, body: unknown = {}, headers: Record<string, string> = {}) =>
    app.handle(new Request(`http://127.0.0.1:11500${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Host: "argos.example.ts.net", Origin: ORIGIN, "Sec-Fetch-Site": "same-origin", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }));
  return { db, app, cal, store: cal.store, clock, logs, notices, scheduler, configDir, get, post };
}
