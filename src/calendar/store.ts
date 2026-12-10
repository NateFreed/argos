// The composite calendar's tables (all prefixed cal_). This module creates them itself and
// keeps its own schema version in cal_state, so it never touches db.ts's user_version.

import type { Database } from "bun:sqlite";

export const SOURCES = [
  "feed-classes", "feed-events", "feed-personal", "feed-other", "imported-deadlines",
  "email-invite", "found-in-email", "study-block", "plan-block", "manual",
] as const;
export type Source = (typeof SOURCES)[number];
export type Kind = "class" | "deadline" | "event" | "invite";
export type Status = "confirmed" | "tentative" | "suggested" | "dismissed" | "duplicate" | "cancelled";
export const PREFS = ["going", "ask", "not_interested", "unset"] as const;
export type Pref = (typeof PREFS)[number];
export const ANSWERS = ["going", "not_going", "maybe"] as const;
export type Answer = (typeof ANSWERS)[number];

export type EventRow = {
  id: number;
  source: Source;
  source_uid: string;
  feed: string;
  title: string;
  start: number;
  end: number;
  all_day: number;
  start_date: string | null;
  end_date: string | null;
  location: string | null;
  course: string | null;
  kind: Kind;
  status: Status;
  provenance: string;
  url: string | null;
  details: string | null;
  sequence: number;
  organizer: string | null;
  email_message_id: string | null;
  created_at: number;
  updated_at: number;
  resolved_at: number | null;
  /** Events-calendar events: the series this one belongs to (cal_series). */
  series_id: string | null;
  /** 1 when the event is a choice (events calendar, optional or unclear invites): it shows on
      the calendar only once the owner (or the series preference) says they're going. */
  optional: number;
};

/** What a source hands the store; the store fills in ids and timestamps. */
export type EventInput = {
  source: Source;
  sourceUid: string;
  title: string;
  start: number;
  end: number;
  allDay?: boolean;
  startDate?: string | null;
  endDate?: string | null;
  location?: string | null;
  course?: string | null;
  kind: Kind;
  status?: Status;
  provenance: string;
  url?: string | null;
  details?: Record<string, unknown> | null;
  sequence?: number;
  organizer?: string | null;
  emailMessageId?: string | null;
  /** Left out: an update keeps the row's current value. */
  seriesId?: string;
  /** Left out: an update keeps the row's current value (a new row is not optional). */
  optional?: boolean;
};

const MIGRATIONS: string[] = [
  `CREATE TABLE cal_events (
     id INTEGER PRIMARY KEY,
     source TEXT NOT NULL,          -- feed-classes, feed-events, imported-deadlines, email-invite, found-in-email, study-block, manual, ...
     source_uid TEXT NOT NULL,      -- unique within the source: the feed's UID (#occurrence), course/assignment id, ...
     feed TEXT NOT NULL,            -- the sync group: rows of a feed that vanish from it are removed
     title TEXT NOT NULL,
     start INTEGER NOT NULL,        -- UTC ms; all-day events start at local midnight
     "end" INTEGER NOT NULL,        -- UTC ms, exclusive; a deadline has end = start
     all_day INTEGER NOT NULL DEFAULT 0,
     start_date TEXT,               -- all-day events: local date, e.g. 2027-01-04
     end_date TEXT,                 -- all-day events: local date, exclusive
     location TEXT,
     course TEXT,                   -- e.g. HIST 115
     kind TEXT NOT NULL,            -- class | deadline | event | invite
     status TEXT NOT NULL DEFAULT 'confirmed', -- confirmed | tentative | suggested | dismissed | duplicate | cancelled
     provenance TEXT NOT NULL,      -- the "where it came from" line
     url TEXT,
     details TEXT,                  -- JSON: points, group, grade, organizer, evidence, ...
     sequence INTEGER NOT NULL DEFAULT 0,
     organizer TEXT,
     email_message_id TEXT,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     resolved_at INTEGER,           -- when the owner accepted or dismissed a suggestion
     UNIQUE (source, source_uid)
   );
   CREATE INDEX cal_events_start ON cal_events (start);
   CREATE INDEX cal_events_feed ON cal_events (feed);
   CREATE TABLE cal_feeds (
     name TEXT PRIMARY KEY,         -- the feed's name ("My Courses"); never its URL
     source TEXT NOT NULL,
     etag TEXT,
     last_modified TEXT,
     content_hash TEXT,
     suspect_hash TEXT,             -- an empty result waiting for a second look before it wipes the feed
     last_checked_at INTEGER,
     last_parsed_at INTEGER,
     last_ok_at INTEGER,
     last_status INTEGER,
     last_error TEXT,
     event_count INTEGER
   );
   CREATE TABLE cal_courses (
     code TEXT PRIMARY KEY,         -- e.g. HIST 115
     name TEXT,
     offering_id INTEGER,
     term TEXT,
     state TEXT,
     updated_at INTEGER NOT NULL
   );
   CREATE TABLE cal_reminders (
     key TEXT PRIMARY KEY,          -- deadline:<event id>:<due ms>:<evening|soon>
     event_id INTEGER,
     via TEXT NOT NULL,             -- notify | log
     sent_at INTEGER NOT NULL
   )`,
  // v2: choices. Events-calendar series and the owner's standing answer for each, their answer per
  // event, questions put to them, the classifier's reasons and their corrections, done marks.
  `ALTER TABLE cal_events ADD COLUMN series_id TEXT;
   ALTER TABLE cal_events ADD COLUMN optional INTEGER NOT NULL DEFAULT 0;
   CREATE INDEX cal_events_series ON cal_events (series_id);
   CREATE TABLE cal_series (
     id TEXT PRIMARY KEY,           -- s_<hash of key>
     source TEXT NOT NULL,          -- feed-events
     key TEXT NOT NULL,             -- what grouped it: uid:..., or t:<title>|o:<organizer> / |l:<location>
     title TEXT NOT NULL,           -- the latest title seen
     organizer TEXT,
     location TEXT,
     first_seen INTEGER NOT NULL,
     last_seen INTEGER NOT NULL
   );
   CREATE TABLE cal_series_prefs (
     series_id TEXT PRIMARY KEY,
     pref TEXT NOT NULL CHECK (pref IN ('going', 'ask', 'not_interested', 'unset')),
     set_by TEXT NOT NULL,          -- owner | secretary | ...; not_interested only ever from owner
     set_at INTEGER NOT NULL,
     note TEXT
   );
   CREATE TABLE cal_answers (       -- keyed like the event, so an answer survives a feed re-sync
     source TEXT NOT NULL,
     source_uid TEXT NOT NULL,
     answer TEXT NOT NULL CHECK (answer IN ('going', 'not_going', 'maybe')),
     set_by TEXT NOT NULL,
     set_at INTEGER NOT NULL,
     PRIMARY KEY (source, source_uid)
   );
   CREATE TABLE cal_questions (     -- "Going to X?" put to the owner through notify()
     id INTEGER PRIMARY KEY,
     source TEXT NOT NULL,
     source_uid TEXT NOT NULL,
     kind TEXT NOT NULL,            -- invite | signup | attend
     title TEXT NOT NULL,
     body TEXT NOT NULL,
     why TEXT,
     due_by INTEGER,                -- answer before this (a sign-up deadline), UTC ms
     asked_at INTEGER NOT NULL,
     via TEXT,                      -- notify | log
     answered_at INTEGER,
     answer TEXT,
     closed_reason TEXT,            -- answered | cancelled | past
     UNIQUE (source, source_uid, kind)
   );
   CREATE TABLE cal_classifications (
     id INTEGER PRIMARY KEY,
     subject TEXT NOT NULL,         -- invite | signup | ...
     source TEXT,
     source_uid TEXT,
     verdict TEXT NOT NULL,         -- required | optional | unclear | ...
     confidence REAL,
     sender_role TEXT,
     why TEXT NOT NULL,             -- short reason, for the owner and for tuning the rules later
     engine TEXT NOT NULL,          -- gemma | rules
     created_at INTEGER NOT NULL
   );
   CREATE INDEX cal_classifications_subject ON cal_classifications (source, source_uid);
   CREATE TABLE cal_corrections (   -- where the owner's answer differed from what the classifier decided
     id INTEGER PRIMARY KEY,
     classification_id INTEGER,
     subject TEXT NOT NULL,
     source TEXT,
     source_uid TEXT,
     was TEXT,
     now TEXT NOT NULL,
     note TEXT,
     by TEXT NOT NULL,
     created_at INTEGER NOT NULL
   );
   CREATE TABLE cal_done (          -- deadlines the owner marked done
     source TEXT NOT NULL,
     source_uid TEXT NOT NULL,
     done_at INTEGER NOT NULL,
     by TEXT NOT NULL,
     PRIMARY KEY (source, source_uid)
   )`,
];

export function migrate(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS cal_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)`);
  const row = db.query(`SELECT value FROM cal_state WHERE key = 'schema_version'`).get() as { value: string } | null;
  const v0 = row ? Number(row.value) : 0;
  for (let v = v0; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]!);
      db.query(`INSERT INTO cal_state (key, value, updated_at) VALUES ('schema_version', $v, $now)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
        .run({ v: String(v + 1), now: Date.now() });
    })();
  }
}

export type SyncResult = { added: number; updated: number; removed: number; unchanged: number };

const FIELDS = ["title", "start", "end", "all_day", "start_date", "end_date", "location", "course", "kind", "status",
  "provenance", "url", "details", "sequence", "organizer", "email_message_id"] as const;

function toRow(e: EventInput) {
  return {
    source: e.source, source_uid: e.sourceUid, title: e.title, start: e.start, end: e.end,
    all_day: e.allDay ? 1 : 0, start_date: e.startDate ?? null, end_date: e.endDate ?? null,
    location: e.location ?? null, course: e.course ?? null, kind: e.kind, status: e.status ?? "confirmed",
    provenance: e.provenance, url: e.url ?? null, details: e.details ? JSON.stringify(e.details) : null,
    sequence: e.sequence ?? 0, organizer: e.organizer ?? null, email_message_id: e.emailMessageId ?? null,
    series_id: e.seriesId ?? null, optional: e.optional === undefined ? null : e.optional ? 1 : 0,
  };
}

export class CalStore {
  constructor(readonly db: Database) {
    migrate(db);
  }

  /** Makes a feed's rows match `events` exactly: adds, updates, and removes the ones that
      vanished. Runs in one transaction, so readers never see half a sync. */
  syncFeed(feed: string, events: EventInput[], now = Date.now()): SyncResult {
    const res: SyncResult = { added: 0, updated: 0, removed: 0, unchanged: 0 };
    this.db.transaction(() => {
      const keep = new Set<string>();
      for (const e of events) {
        const r = this.upsertRow(feed, e, now);
        res[r]++;
        keep.add(`${e.source}\u0000${e.sourceUid}`);
      }
      const existing = this.db.query(`SELECT id, source, source_uid FROM cal_events WHERE feed = $feed`).all({ feed }) as
        { id: number; source: string; source_uid: string }[];
      for (const x of existing) {
        if (!keep.has(`${x.source}\u0000${x.source_uid}`)) {
          this.db.query(`DELETE FROM cal_events WHERE id = $id`).run({ id: x.id });
          res.removed++;
        }
      }
    })();
    return res;
  }

  /** Inserts or updates one row by (source, source_uid). */
  upsert(feed: string, e: EventInput, now = Date.now()): "added" | "updated" | "unchanged" {
    return this.db.transaction(() => this.upsertRow(feed, e, now))();
  }

  private upsertRow(feed: string, e: EventInput, now: number): "added" | "updated" | "unchanged" {
    const row = toRow(e);
    const old = this.db.query(`SELECT * FROM cal_events WHERE source = $source AND source_uid = $source_uid`)
      .get({ source: row.source, source_uid: row.source_uid }) as EventRow | null;
    if (!old) {
      this.db.query(
        `INSERT INTO cal_events (source, source_uid, feed, title, start, "end", all_day, start_date, end_date, location, course,
           kind, status, provenance, url, details, sequence, organizer, email_message_id, created_at, updated_at, series_id, optional)
         VALUES ($source, $source_uid, $feed, $title, $start, $end, $all_day, $start_date, $end_date, $location, $course,
           $kind, $status, $provenance, $url, $details, $sequence, $organizer, $email_message_id, $now, $now, $series_id, COALESCE($optional, 0))`,
      ).run({ ...row, feed, now });
      return "added";
    }
    const same = old.feed === feed && FIELDS.every(f => (old as Record<string, unknown>)[f] === (row as Record<string, unknown>)[f])
      && (row.series_id === null || row.series_id === old.series_id) && (row.optional === null || row.optional === old.optional);
    if (same) return "unchanged";
    this.db.query(
      `UPDATE cal_events SET feed = $feed, title = $title, start = $start, "end" = $end, all_day = $all_day,
         start_date = $start_date, end_date = $end_date, location = $location, course = $course, kind = $kind,
         status = $status, provenance = $provenance, url = $url, details = $details, sequence = $sequence,
         organizer = $organizer, email_message_id = $email_message_id, updated_at = $now,
         series_id = COALESCE($series_id, series_id), optional = COALESCE($optional, optional)
       WHERE id = $id`,
    ).run({ ...row, feed, now, id: old.id });
    return "updated";
  }

  /** Adds a row only if (source, source_uid) is new; returns the row either way. Used for
      suggestions, so one the owner dismissed stays dismissed when the email is read again. */
  insertIfNew(feed: string, e: EventInput, now = Date.now()): { row: EventRow; added: boolean } {
    const before = this.bySourceUid(e.source, e.sourceUid);
    if (before) return { row: before, added: false };
    this.upsert(feed, e, now);
    return { row: this.bySourceUid(e.source, e.sourceUid)!, added: true };
  }

  get(id: number): EventRow | null {
    return (this.db.query(`SELECT * FROM cal_events WHERE id = $id`).get({ id }) as EventRow) ?? null;
  }

  bySourceUid(source: string, sourceUid: string): EventRow | null {
    return (this.db.query(`SELECT * FROM cal_events WHERE source = $source AND source_uid = $sourceUid`)
      .get({ source, sourceUid }) as EventRow) ?? null;
  }

  byFeed(feed: string): EventRow[] {
    return this.db.query(`SELECT * FROM cal_events WHERE feed = $feed ORDER BY start`).all({ feed }) as EventRow[];
  }

  setStatus(id: number, status: Status, now = Date.now()): void {
    this.db.query(`UPDATE cal_events SET status = $status, updated_at = $now WHERE id = $id`).run({ id, status, now });
  }

  /** Changes a row's optional flag and, if given, its "where it came from" line. */
  setOptional(id: number, optional: boolean, provenance?: string, now = Date.now()): void {
    this.db.query(`UPDATE cal_events SET optional = $optional, provenance = COALESCE($provenance, provenance), updated_at = $now WHERE id = $id`)
      .run({ id, optional: optional ? 1 : 0, provenance: provenance ?? null, now });
  }

  /** Changes a row's status, provenance and details in place (no re-sync). */
  patch(id: number, f: { status?: Status; provenance?: string; details?: Record<string, unknown> | null }, now = Date.now()): void {
    this.db.query(`UPDATE cal_events SET status = COALESCE($status, status), provenance = COALESCE($provenance, provenance),
                     details = CASE WHEN $setDetails THEN $details ELSE details END, updated_at = $now WHERE id = $id`)
      .run({ id, status: f.status ?? null, provenance: f.provenance ?? null, setDetails: f.details !== undefined ? 1 : 0,
             details: f.details ? JSON.stringify(f.details) : null, now });
  }

  /** Every row of a source, optionally only those starting in [from, to). */
  bySource(source: Source, from = -Infinity, to = Infinity): EventRow[] {
    return (this.db.query(`SELECT * FROM cal_events WHERE source = $source ORDER BY start, id`).all({ source }) as EventRow[])
      .filter(r => r.start >= from && r.start < to);
  }

  /** Accepts or dismisses a suggestion. Returns null if there's no such suggestion. */
  resolveSuggestion(id: number, answer: "accept" | "dismiss", now = Date.now()): EventRow | null {
    const row = this.get(id);
    if (!row || row.source !== "found-in-email") return null;
    const status: Status = answer === "accept" ? "confirmed" : "dismissed";
    if (row.status !== status) {
      this.db.query(`UPDATE cal_events SET status = $status, resolved_at = $now, updated_at = $now WHERE id = $id`)
        .run({ id, status, now });
    }
    return this.get(id);
  }

  /** Rows overlapping [from, to). A zero-length row (a deadline) counts if it starts in the range. */
  range(from: number, to: number, statuses: Status[]): EventRow[] {
    const list = statuses.map(s => `'${s.replace(/'/g, "")}'`).join(",");
    return this.db.query(
      `SELECT * FROM cal_events
       WHERE start < $to AND ("end" > $from OR start >= $from) AND status IN (${list})
       ORDER BY start, all_day DESC, id`,
    ).all({ from, to }) as EventRow[];
  }

  deleteFeed(feed: string): number {
    return this.db.query(`DELETE FROM cal_events WHERE feed = $feed`).run({ feed }).changes;
  }

  counts(): Record<string, number> {
    const rows = this.db.query(`SELECT source || ':' || status AS k, COUNT(*) AS n FROM cal_events GROUP BY source, status`).all() as { k: string; n: number }[];
    return Object.fromEntries(rows.map(r => [r.k, r.n]));
  }

  // --- feeds ---
  feed(name: string): FeedRow | null {
    return (this.db.query(`SELECT * FROM cal_feeds WHERE name = $name`).get({ name }) as FeedRow) ?? null;
  }
  feeds(): FeedRow[] {
    return this.db.query(`SELECT * FROM cal_feeds ORDER BY name`).all() as FeedRow[];
  }
  saveFeed(f: Partial<FeedRow> & { name: string; source: string }): void {
    const old = this.feed(f.name);
    const merged = { ...EMPTY_FEED, ...old, ...f };
    this.db.query(
      `INSERT INTO cal_feeds (name, source, etag, last_modified, content_hash, suspect_hash, last_checked_at, last_parsed_at,
         last_ok_at, last_status, last_error, event_count)
       VALUES ($name, $source, $etag, $last_modified, $content_hash, $suspect_hash, $last_checked_at, $last_parsed_at,
         $last_ok_at, $last_status, $last_error, $event_count)
       ON CONFLICT(name) DO UPDATE SET source = excluded.source, etag = excluded.etag, last_modified = excluded.last_modified,
         content_hash = excluded.content_hash, suspect_hash = excluded.suspect_hash, last_checked_at = excluded.last_checked_at,
         last_parsed_at = excluded.last_parsed_at, last_ok_at = excluded.last_ok_at, last_status = excluded.last_status,
         last_error = excluded.last_error, event_count = excluded.event_count`,
    ).run(merged);
  }
  removeFeedRow(name: string): void {
    this.db.query(`DELETE FROM cal_feeds WHERE name = $name`).run({ name });
  }

  // --- courses ---
  saveCourse(c: { code: string; name: string | null; offeringId: number | null; term: string | null; state: string | null }, now = Date.now()): void {
    this.db.query(
      `INSERT INTO cal_courses (code, name, offering_id, term, state, updated_at) VALUES ($code, $name, $offeringId, $term, $state, $now)
       ON CONFLICT(code) DO UPDATE SET name = excluded.name, offering_id = excluded.offering_id, term = excluded.term,
         state = excluded.state, updated_at = excluded.updated_at`,
    ).run({ ...c, now });
  }
  /** Records a course seen on the calendar (a class feed's "PHIL 101" titles) unless it's known already. */
  noteCourse(code: string, now = Date.now()): void {
    this.db.query(`INSERT INTO cal_courses (code, updated_at) VALUES ($code, $now) ON CONFLICT(code) DO NOTHING`).run({ code, now });
  }
  courseCodes(): string[] {
    return (this.db.query(`SELECT code FROM cal_courses ORDER BY code`).all() as { code: string }[]).map(r => r.code);
  }
  courseNames(): Map<string, string> {
    const rows = this.db.query(`SELECT code, name FROM cal_courses WHERE name IS NOT NULL`).all() as { code: string; name: string }[];
    return new Map(rows.map(r => [r.code, r.name]));
  }

  // --- reminders ---
  reminder(key: string): { key: string; via: string; sent_at: number } | null {
    return (this.db.query(`SELECT key, via, sent_at FROM cal_reminders WHERE key = $key`).get({ key }) as never) ?? null;
  }
  saveReminder(key: string, eventId: number, via: "notify" | "log", now = Date.now()): void {
    this.db.query(
      `INSERT INTO cal_reminders (key, event_id, via, sent_at) VALUES ($key, $eventId, $via, $now)
       ON CONFLICT(key) DO UPDATE SET via = excluded.via, sent_at = excluded.sent_at`,
    ).run({ key, eventId, via, now });
  }
  pruneReminders(before: number): void {
    this.db.query(`DELETE FROM cal_reminders WHERE sent_at < $before`).run({ before });
  }

  // --- series and answers ---
  saveSeries(s: { id: string; source: string; key: string; title: string; organizer: string | null; location: string | null }, now = Date.now()): void {
    this.db.query(
      `INSERT INTO cal_series (id, source, key, title, organizer, location, first_seen, last_seen)
       VALUES ($id, $source, $key, $title, $organizer, $location, $now, $now)
       ON CONFLICT(id) DO UPDATE SET title = excluded.title, organizer = COALESCE(excluded.organizer, organizer),
         location = COALESCE(excluded.location, location), last_seen = excluded.last_seen`,
    ).run({ ...s, now });
  }
  series(id: string): SeriesRow | null {
    return (this.db.query(`SELECT * FROM cal_series WHERE id = $id`).get({ id }) as SeriesRow) ?? null;
  }
  allSeries(): SeriesRow[] {
    return this.db.query(`SELECT * FROM cal_series ORDER BY title COLLATE NOCASE`).all() as SeriesRow[];
  }
  seriesPref(id: string): PrefRow {
    return (this.db.query(`SELECT * FROM cal_series_prefs WHERE series_id = $id`).get({ id }) as PrefRow)
      ?? { series_id: id, pref: "unset", set_by: null, set_at: null, note: null };
  }
  prefs(): Map<string, PrefRow> {
    const rows = this.db.query(`SELECT * FROM cal_series_prefs`).all() as PrefRow[];
    return new Map(rows.map(r => [r.series_id, r]));
  }
  setSeriesPref(id: string, pref: Pref, by: string, now = Date.now(), note: string | null = null): void {
    this.db.query(
      `INSERT INTO cal_series_prefs (series_id, pref, set_by, set_at, note) VALUES ($id, $pref, $by, $now, $note)
       ON CONFLICT(series_id) DO UPDATE SET pref = excluded.pref, set_by = excluded.set_by, set_at = excluded.set_at, note = excluded.note`,
    ).run({ id, pref, by, now, note });
  }

  answer(source: string, sourceUid: string): AnswerRow | null {
    return (this.db.query(`SELECT * FROM cal_answers WHERE source = $source AND source_uid = $sourceUid`).get({ source, sourceUid }) as AnswerRow) ?? null;
  }
  answers(): Map<string, AnswerRow> {
    const rows = this.db.query(`SELECT * FROM cal_answers`).all() as AnswerRow[];
    return new Map(rows.map(r => [`${r.source}\u0000${r.source_uid}`, r]));
  }
  /** null clears the answer. */
  setAnswer(source: string, sourceUid: string, answer: Answer | null, by: string, now = Date.now()): void {
    if (answer === null) {
      this.db.query(`DELETE FROM cal_answers WHERE source = $source AND source_uid = $sourceUid`).run({ source, sourceUid });
      return;
    }
    this.db.query(
      `INSERT INTO cal_answers (source, source_uid, answer, set_by, set_at) VALUES ($source, $sourceUid, $answer, $by, $now)
       ON CONFLICT(source, source_uid) DO UPDATE SET answer = excluded.answer, set_by = excluded.set_by, set_at = excluded.set_at`,
    ).run({ source, sourceUid, answer, by, now });
  }

  // --- questions ---
  question(id: number): QuestionRow | null {
    return (this.db.query(`SELECT * FROM cal_questions WHERE id = $id`).get({ id }) as QuestionRow) ?? null;
  }
  questionFor(source: string, sourceUid: string, kind?: string): QuestionRow | null {
    return (this.db.query(`SELECT * FROM cal_questions WHERE source = $source AND source_uid = $sourceUid
                           AND ($kind IS NULL OR kind = $kind) ORDER BY answered_at IS NOT NULL, id DESC LIMIT 1`)
      .get({ source, sourceUid, kind: kind ?? null }) as QuestionRow) ?? null;
  }
  /** Adds a question unless one of that kind exists for the event. Returns it and whether it's new. */
  openQuestion(q: { source: string; sourceUid: string; kind: string; title: string; body: string; why: string | null; dueBy: number | null }, now = Date.now()): { row: QuestionRow; added: boolean } {
    const before = this.db.query(`SELECT * FROM cal_questions WHERE source = $source AND source_uid = $sourceUid AND kind = $kind`)
      .get({ source: q.source, sourceUid: q.sourceUid, kind: q.kind }) as QuestionRow | null;
    if (before) return { row: before, added: false };
    const id = Number(this.db.query(
      `INSERT INTO cal_questions (source, source_uid, kind, title, body, why, due_by, asked_at) VALUES ($source, $sourceUid, $kind, $title, $body, $why, $dueBy, $now)`,
    ).run({ ...q, now }).lastInsertRowid);
    return { row: this.question(id)!, added: true };
  }
  setQuestionVia(id: number, via: "notify" | "log"): void {
    this.db.query(`UPDATE cal_questions SET via = $via WHERE id = $id`).run({ id, via });
  }
  /** Closes the event's open questions. */
  closeQuestions(source: string, sourceUid: string, reason: "answered" | "cancelled" | "past", answer: string | null, now = Date.now()): number {
    return this.db.query(`UPDATE cal_questions SET answered_at = $now, answer = $answer, closed_reason = $reason
                          WHERE source = $source AND source_uid = $sourceUid AND answered_at IS NULL`)
      .run({ source, sourceUid, reason, answer, now }).changes;
  }
  openQuestions(): QuestionRow[] {
    return this.db.query(`SELECT * FROM cal_questions WHERE answered_at IS NULL ORDER BY asked_at, id`).all() as QuestionRow[];
  }

  // --- classifications and corrections ---
  addClassification(c: { subject: string; source: string | null; sourceUid: string | null; verdict: string; confidence: number | null; senderRole: string | null; why: string; engine: string }, now = Date.now()): number {
    return Number(this.db.query(
      `INSERT INTO cal_classifications (subject, source, source_uid, verdict, confidence, sender_role, why, engine, created_at)
       VALUES ($subject, $source, $sourceUid, $verdict, $confidence, $senderRole, $why, $engine, $now)`,
    ).run({ ...c, why: c.why.slice(0, 300), now }).lastInsertRowid);
  }
  latestClassification(source: string, sourceUid: string, subject?: string): ClassificationRow | null {
    return (this.db.query(`SELECT * FROM cal_classifications WHERE source = $source AND source_uid = $sourceUid
                           AND ($subject IS NULL OR subject = $subject) ORDER BY id DESC LIMIT 1`)
      .get({ source, sourceUid, subject: subject ?? null }) as ClassificationRow) ?? null;
  }
  classifications(limit = 50): ClassificationRow[] {
    return this.db.query(`SELECT * FROM cal_classifications ORDER BY id DESC LIMIT $limit`).all({ limit }) as ClassificationRow[];
  }
  addCorrection(c: { classificationId: number | null; subject: string; source: string | null; sourceUid: string | null; was: string | null; now: string; note: string | null; by: string }, at = Date.now()): number {
    return Number(this.db.query(
      `INSERT INTO cal_corrections (classification_id, subject, source, source_uid, was, now, note, by, created_at)
       VALUES ($classificationId, $subject, $source, $sourceUid, $was, $now, $note, $by, $at)`,
    ).run({ ...c, note: c.note?.slice(0, 500) ?? null, at }).lastInsertRowid);
  }
  corrections(limit = 50): CorrectionRow[] {
    return this.db.query(`SELECT * FROM cal_corrections ORDER BY id DESC LIMIT $limit`).all({ limit }) as CorrectionRow[];
  }

  // --- done marks ---
  markDone(source: string, sourceUid: string, by: string, now = Date.now()): void {
    this.db.query(`INSERT INTO cal_done (source, source_uid, done_at, by) VALUES ($source, $sourceUid, $now, $by)
                   ON CONFLICT(source, source_uid) DO UPDATE SET done_at = excluded.done_at, by = excluded.by`).run({ source, sourceUid, now, by });
  }
  markUndone(source: string, sourceUid: string): void {
    this.db.query(`DELETE FROM cal_done WHERE source = $source AND source_uid = $sourceUid`).run({ source, sourceUid });
  }
  doneAt(source: string, sourceUid: string): number | null {
    return (this.db.query(`SELECT done_at FROM cal_done WHERE source = $source AND source_uid = $sourceUid`).get({ source, sourceUid }) as { done_at: number } | null)?.done_at ?? null;
  }

  // --- settings (GET/PUT /api/settings/calendar) ---
  settings(): CalSettings {
    let saved: Partial<CalSettings> = {};
    try { saved = JSON.parse(this.state("settings") ?? "{}"); } catch { /* defaults */ }
    return { eveningReminder: typeof saved.eveningReminder === "boolean" ? saved.eveningReminder : DEFAULT_SETTINGS.eveningReminder };
  }
  saveSettings(p: Partial<CalSettings>, now = Date.now()): CalSettings {
    const next = { ...this.settings(), ...p };
    this.setState("settings", JSON.stringify(next), now);
    return next;
  }

  // --- small state ---
  state(key: string): string | null {
    return (this.db.query(`SELECT value FROM cal_state WHERE key = $key`).get({ key }) as { value: string } | null)?.value ?? null;
  }
  setState(key: string, value: string, now = Date.now()): void {
    this.db.query(`INSERT INTO cal_state (key, value, updated_at) VALUES ($key, $value, $now)
                   ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run({ key, value, now });
  }
}

export type CalSettings = {
  /** The 8 pm reminder the evening before something is due. */
  eveningReminder: boolean;
};
export const DEFAULT_SETTINGS: CalSettings = { eveningReminder: true };

export type SeriesRow = { id: string; source: string; key: string; title: string; organizer: string | null; location: string | null; first_seen: number; last_seen: number };
export type PrefRow = { series_id: string; pref: Pref; set_by: string | null; set_at: number | null; note: string | null };
export type AnswerRow = { source: string; source_uid: string; answer: Answer; set_by: string; set_at: number };
export type QuestionRow = {
  id: number; source: string; source_uid: string; kind: string; title: string; body: string; why: string | null; due_by: number | null;
  asked_at: number; via: string | null; answered_at: number | null; answer: string | null; closed_reason: string | null;
};
export type ClassificationRow = {
  id: number; subject: string; source: string | null; source_uid: string | null; verdict: string; confidence: number | null;
  sender_role: string | null; why: string; engine: string; created_at: number;
};
export type CorrectionRow = {
  id: number; classification_id: number | null; subject: string; source: string | null; source_uid: string | null;
  was: string | null; now: string; note: string | null; by: string; created_at: number;
};

export type FeedRow = {
  name: string;
  source: string;
  etag: string | null;
  last_modified: string | null;
  content_hash: string | null;
  suspect_hash: string | null;
  last_checked_at: number | null;
  last_parsed_at: number | null;
  last_ok_at: number | null;
  last_status: number | null;
  last_error: string | null;
  event_count: number | null;
};

const EMPTY_FEED: Omit<FeedRow, "name" | "source"> = {
  etag: null, last_modified: null, content_hash: null, suspect_hash: null, last_checked_at: null, last_parsed_at: null,
  last_ok_at: null, last_status: null, last_error: null, event_count: null,
};
