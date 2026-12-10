// The core tables. CREATE ... IF NOT EXISTS, like the mail and notify modules (no migration order to manage).

import type { Database } from "bun:sqlite";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at INTEGER NOT NULL);

  CREATE TABLE IF NOT EXISTS engine_log (
    id INTEGER PRIMARY KEY,
    ts INTEGER NOT NULL,
    sector TEXT NOT NULL,
    engine TEXT NOT NULL CHECK (engine IN ('nuc','claude')),
    what TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS engine_log_ts ON engine_log (ts);

  CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    note TEXT,
    due_date TEXT,
    due_time TEXT,
    priority TEXT NOT NULL DEFAULT 'week',
    status TEXT NOT NULL DEFAULT 'open',
    later_until TEXT,
    sector TEXT NOT NULL DEFAULT 'secretary',
    source TEXT NOT NULL DEFAULT 'owner',
    source_ref TEXT,
    course TEXT,
    kind TEXT,
    units_total INTEGER,
    units_done INTEGER,
    unit TEXT,
    est_min_low INTEGER,
    est_min_high INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    done_at INTEGER,
    engine TEXT,
    window_start TEXT,
    window_end TEXT,
    duration_min INTEGER,
    needs TEXT NOT NULL DEFAULT '[]',
    scheduled_start INTEGER,
    scheduled_end INTEGER,
    scheduled_by TEXT
  );
  CREATE INDEX IF NOT EXISTS tasks_status ON tasks (status, due_date);
  CREATE TABLE IF NOT EXISTS tasks_history (
    id INTEGER PRIMARY KEY,
    task_id INTEGER NOT NULL,
    action TEXT NOT NULL,           -- create | update | delete
    before_json TEXT,
    at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS tasks_history_task ON tasks_history (task_id, id);

  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY,
    thread TEXT NOT NULL,
    role TEXT NOT NULL,
    author TEXT NOT NULL,
    text TEXT NOT NULL,
    via TEXT,
    engine TEXT,
    kind TEXT NOT NULL DEFAULT 'text',
    meta TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS messages_thread ON messages (thread, id);
  CREATE TABLE IF NOT EXISTS thread_reads (thread TEXT PRIMARY KEY, last_id INTEGER NOT NULL, read_at INTEGER NOT NULL);

  CREATE TABLE IF NOT EXISTS board_items (
    id INTEGER PRIMARY KEY,
    from_sector TEXT NOT NULL,
    to_sector TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'new',
    project TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS board_to ON board_items (to_sector, status);
  CREATE TABLE IF NOT EXISTS board_comments (
    id INTEGER PRIMARY KEY,
    item_id INTEGER NOT NULL REFERENCES board_items(id) ON DELETE CASCADE,
    author TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS board_comments_item ON board_comments (item_id);

  CREATE TABLE IF NOT EXISTS ui_tiles (
    id INTEGER PRIMARY KEY,
    place TEXT NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    data TEXT NOT NULL,
    lifetime TEXT NOT NULL,
    until_date TEXT,
    added_by TEXT NOT NULL,
    proposed INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    removed_at INTEGER,
    removed_reason TEXT,
    lifetime_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS ui_tiles_place ON ui_tiles (place, removed_at);
  CREATE TABLE IF NOT EXISTS ui_tiles_history (
    id INTEGER PRIMARY KEY,
    tile_id INTEGER NOT NULL,
    action TEXT NOT NULL,           -- add | keep | remove
    before_json TEXT,
    at INTEGER NOT NULL,
    undone_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS briefs (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL,
    date TEXT NOT NULL,
    bluf TEXT NOT NULL,
    sections TEXT NOT NULL,
    text TEXT NOT NULL,
    engine TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS briefs_kind ON briefs (kind, date);

  CREATE TABLE IF NOT EXISTS search_docs (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, ref TEXT NOT NULL, at INTEGER NOT NULL, UNIQUE (kind, ref));
  CREATE VIRTUAL TABLE IF NOT EXISTS core_fts USING fts5(title, body, tokenize = 'unicode61 remove_diacritics 2');
`;

export function createCoreTables(db: Database): void {
  db.exec(SCHEMA);
  // board_items.agent: the Builder agent that asked, so a notification tap opens its thread.
  const cols = new Set((db.query("PRAGMA table_info(board_items)").all() as { name: string }[]).map(c => c.name));
  if (!cols.has("agent")) db.exec("ALTER TABLE board_items ADD COLUMN agent TEXT");
}
