// Study's own tables (all prefixed study_ or plan_). Schema version lives in study_state, so this
// never touches db.ts's user_version. The `tasks` table belongs to v1-core and is only read and
// updated here (see tasks.ts).

import type { Database } from "bun:sqlite";

const MIGRATIONS: string[] = [
  `CREATE TABLE study_sessions (   -- timed or confirmed work: what pace is learned from
     id INTEGER PRIMARY KEY,
     task_id INTEGER,
     course TEXT NOT NULL,
     kind TEXT NOT NULL,
     wkey TEXT NOT NULL,           -- the book or author ("Locke, Second Treatise")
     minutes REAL NOT NULL,
     units REAL NOT NULL,
     source TEXT NOT NULL,         -- timer | confirmed | adjusted
     block_id INTEGER,
     created_at INTEGER NOT NULL
   );
   CREATE INDEX study_sessions_key ON study_sessions (course, kind, wkey);
   CREATE TABLE study_pace_set (   -- a rate the owner typed in; learning resumes from it
     course TEXT NOT NULL,
     kind TEXT NOT NULL,
     wkey TEXT NOT NULL,
     rate REAL NOT NULL,           -- minutes per unit
     set_at INTEGER NOT NULL,
     PRIMARY KEY (course, kind, wkey)
   );
   CREATE TABLE study_blocks (     -- focus blocks; each is mirrored in the calendar as source study-block
     id INTEGER PRIMARY KEY,
     task_id INTEGER NOT NULL,
     course TEXT,
     title TEXT NOT NULL,
     date TEXT NOT NULL,
     start INTEGER NOT NULL,
     "end" INTEGER NOT NULL,
     minutes INTEGER NOT NULL,
     units REAL NOT NULL DEFAULT 0,
     unit TEXT,
     est_low INTEGER,
     est_high INTEGER,
     why TEXT,
     status TEXT NOT NULL DEFAULT 'planned',   -- planned | running | done | missed
     started_at INTEGER,
     stopped_at INTEGER,
     actual_min REAL,
     actual_units REAL,
     created_at INTEGER NOT NULL
   );
   CREATE INDEX study_blocks_date ON study_blocks (date);
   CREATE TABLE plan_slots (       -- where the planner put a flexible task (also mirrored onto tasks.scheduled_*)
     task_id INTEGER PRIMARY KEY,
     start INTEGER NOT NULL,
     "end" INTEGER NOT NULL,
     place TEXT,
     why TEXT,
     created_at INTEGER NOT NULL
   );
   CREATE TABLE plan_questions (   -- questions the planner put to the owner, once each
     task_id INTEGER NOT NULL,
     kind TEXT NOT NULL,           -- unknown_place | window_closing | no_room
     asked_at INTEGER NOT NULL,
     ref TEXT,
     body TEXT,
     PRIMARY KEY (task_id, kind)
   );
   CREATE TABLE study_quiz_questions (
     id INTEGER PRIMARY KEY,
     course TEXT NOT NULL,
     topic TEXT,
     question TEXT NOT NULL,
     reference TEXT,
     engine TEXT NOT NULL DEFAULT 'nuc',
     created_at INTEGER NOT NULL,
     answered_at INTEGER
   );
   CREATE TABLE study_quiz_results (
     id INTEGER PRIMARY KEY,
     question_id INTEGER,
     course TEXT NOT NULL,
     topic TEXT,
     question TEXT NOT NULL,
     answer TEXT,
     grade TEXT NOT NULL,          -- got | almost | not_yet
     score REAL NOT NULL,          -- 1, 0.5, 0
     feedback TEXT,
     engine TEXT NOT NULL,         -- nuc | claude
     created_at INTEGER NOT NULL
   );
   CREATE INDEX study_quiz_results_course ON study_quiz_results (course, created_at)`,
];

export function migrate(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS study_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)`);
  const row = db.query(`SELECT value FROM study_state WHERE key = 'schema_version'`).get() as { value: string } | null;
  const v0 = row ? Number(row.value) : 0;
  for (let v = v0; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]!);
      db.query(`INSERT INTO study_state (key, value, updated_at) VALUES ('schema_version', $v, $now)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
        .run({ v: String(v + 1), now: Date.now() });
    })();
  }
}

export function getState(db: Database, key: string): string | null {
  return (db.query(`SELECT value FROM study_state WHERE key = $key`).get({ key }) as { value: string } | null)?.value ?? null;
}
export function setState(db: Database, key: string, value: string, now = Date.now()): void {
  db.query(`INSERT INTO study_state (key, value, updated_at) VALUES ($key, $value, $now)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run({ key, value, now });
}
