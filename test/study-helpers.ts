// Shared set-up for the Study tests. Everything here is made up. The tasks table is v1-core's;
// this makes the contract's columns (plus the planner's) so Study runs on its own.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { openDb } from "../src/db";
import { Study, route, type StudyOptions } from "../src/study/index";
import type { Whereabouts } from "../src/study/hub";

export const TZ = "America/Chicago";
export const NOW = Date.parse("2026-12-09T15:00:00Z"); // Wed 9:00 am in Chicago
export const DAY = 86_400_000;

export function makeTasksTable(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY, title TEXT NOT NULL, note TEXT, due_date TEXT, due_time TEXT, priority TEXT DEFAULT 'week',
    status TEXT NOT NULL DEFAULT 'open', later_until INTEGER, sector TEXT, source TEXT DEFAULT 'owner', source_ref TEXT, course TEXT, kind TEXT,
    units_total REAL, units_done REAL DEFAULT 0, unit TEXT, est_min_low INTEGER, est_min_high INTEGER, created_at INTEGER, updated_at INTEGER, done_at INTEGER, engine TEXT,
    window_start TEXT, window_end TEXT, duration_min INTEGER, needs TEXT, scheduled_start INTEGER, scheduled_end INTEGER, scheduled_by TEXT)`);
}

export function addTask(db: Database, t: Record<string, string | number | null>): number {
  const cols = Object.keys(t);
  return Number(db.query(`INSERT INTO tasks (${cols.join(",")}, created_at, updated_at) VALUES (${cols.map(c => "$" + c).join(",")}, $__n, $__n)`)
    .run({ ...t, __n: NOW } as never).lastInsertRowid);
}

export type Harness = Awaited<ReturnType<typeof makeStudy>>;

export async function makeStudy(o: Partial<StudyOptions> & { whereabouts?: Whereabouts[] | null; capMin?: number } = {}) {
  const db = openDb(":memory:");
  makeTasksTable(db);
  const dir = mkdtempSync(join(tmpdir(), "study-test-"));
  process.env.HUB_NOTEBOOK = join(dir, "notebook");
  const clock = { now: NOW };
  const asked: { title: string; body: string; sector: string }[] = [];
  const where = o.whereabouts === undefined ? [] : o.whereabouts;
  const chatLog: { system: string; user: string }[] = [];
  const { whereabouts: _w, capMin: _c, ...rest } = o;
  const study = new Study(db, {
    tz: TZ, box: "box", now: () => clock.now, log: () => {}, jobs: false,
    chat: async r => { chatLog.push({ system: r.system, user: r.user }); return (o as { reply?: (r: { system: string; user: string }) => string }).reply?.(r) ?? "{}"; },
    ask: async q => { asked.push(q); return String(asked.length); },
    capMin: () => o.capMin ?? 240,
    whereabouts: async () => where,
    ...rest,
  } as StudyOptions);
  const call = (method: string, path: string, body?: unknown) => route(study, new Request(`http://127.0.0.1:11500${path}`, {
    method, headers: { "Content-Type": "application/json", Origin: "https://argos.example.ts.net", Host: "argos.example.ts.net", "Sec-Fetch-Site": "same-origin" },
    body: body === undefined ? undefined : JSON.stringify(body),
  })).then(async r => ({ status: r!.status, body: await r!.json() as any }));
  const course = (code: string, name: string, state = "This course opens on Jan 4, 2027") => study.cal.saveCourse({ code, name, offeringId: 1, term: "Winter 2027", state });
  return { db, study, clock, asked, chatLog, call, course, dir };
}

export const localMs = (date: string, h: number, mi = 0) => Date.parse(`${date}T${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}:00-06:00`);
