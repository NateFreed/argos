// The hub's mail tables. Metadata, the triage result and a snippet only: full bodies stay in the
// mailboxes and are fetched through the mail service when the app opens a message.

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { ParsedMail, Person } from "./parse";
import type { AccountInfo, AccountState, Cursor } from "./protocol";
import type { Decision, Priority } from "./triage";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS mail_accounts (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,                -- imap
    label TEXT NOT NULL,
    address TEXT NOT NULL,
    state TEXT,                        -- from the mail service: watching | backoff | connecting | ...
    state_since INTEGER,
    last_error TEXT,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mail_items (
    id INTEGER PRIMARY KEY,
    message_id TEXT NOT NULL UNIQUE,   -- "<...>"; copies of one message in two inboxes share it
    account TEXT NOT NULL,             -- the account it first arrived in
    thread_key TEXT NOT NULL,
    in_reply_to TEXT,
    references_json TEXT NOT NULL DEFAULT '[]',
    from_name TEXT NOT NULL DEFAULT '',
    from_addr TEXT NOT NULL DEFAULT '',
    reply_to_json TEXT NOT NULL DEFAULT '[]',
    to_json TEXT NOT NULL DEFAULT '[]',
    cc_json TEXT NOT NULL DEFAULT '[]',
    subject TEXT NOT NULL DEFAULT '',
    sent_at INTEGER,                   -- the Date header
    received_at INTEGER NOT NULL,      -- when it reached the mailbox
    snippet TEXT NOT NULL DEFAULT '',
    size INTEGER NOT NULL DEFAULT 0,
    attachments_json TEXT NOT NULL DEFAULT '[]',
    has_calendar INTEGER NOT NULL DEFAULT 0,
    bulk INTEGER NOT NULL DEFAULT 0,
    auth_failed INTEGER NOT NULL DEFAULT 0,
    automated INTEGER NOT NULL DEFAULT 0,
    truncated INTEGER NOT NULL DEFAULT 0,
    backfill INTEGER NOT NULL DEFAULT 0,
    priority TEXT,                     -- high | normal | low: the final call (or the owner's correction)
    model_priority TEXT,               -- what the model said before the rules
    confidence TEXT,                   -- sure | unsure (the model's)
    why TEXT,                          -- the model's reason plus any rule that changed it
    corrected_at INTEGER,              -- The owner set the priority themselves (see mail_feedback)
    category TEXT,
    summary TEXT,
    about TEXT,
    needs_reply INTEGER,
    dates_json TEXT,
    triage_status TEXT NOT NULL DEFAULT 'pending',   -- pending | done | fallback
    triage_by TEXT,                    -- local (the box's own model) | rules
    triage_attempts INTEGER NOT NULL DEFAULT 0,
    triage_error TEXT,
    triaged_at INTEGER,
    notified_at INTEGER,
    created_at INTEGER NOT NULL,
    seen INTEGER,                      -- NULL not known (no IMAP copy) | 0 unread | 1 read | 2 gone from the inbox (archived or deleted)
    seen_at INTEGER,                   -- when the hub first saw it read or gone
    done_at INTEGER,                   -- handled: The owner tapped Done, or it was auto-done (done_by)
    done_by TEXT                       -- owner | read (a security notice they opened in Mail) | replied (their reply is in Sent) | kept (the owner undid Done: never auto-done again)
  );
  CREATE INDEX IF NOT EXISTS mail_items_received ON mail_items (received_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS mail_items_triage ON mail_items (triage_status, id);
  CREATE TABLE IF NOT EXISTS mail_sources (
    item_id INTEGER NOT NULL REFERENCES mail_items(id) ON DELETE CASCADE,
    account TEXT NOT NULL,
    mailbox TEXT NOT NULL,
    uidvalidity INTEGER NOT NULL,
    uid INTEGER NOT NULL,
    added_at INTEGER NOT NULL,
    PRIMARY KEY (account, mailbox, uidvalidity, uid)
  );
  CREATE INDEX IF NOT EXISTS mail_sources_item ON mail_sources (item_id);
  CREATE TABLE IF NOT EXISTS mail_cursors (
    account TEXT NOT NULL,
    mailbox TEXT NOT NULL,
    uidvalidity INTEGER NOT NULL,
    uid INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (account, mailbox)
  );
  CREATE TABLE IF NOT EXISTS mail_drafts (
    id INTEGER PRIMARY KEY,
    item_id INTEGER REFERENCES mail_items(id) ON DELETE SET NULL,
    account TEXT NOT NULL,
    folder TEXT,
    message_id TEXT,
    to_json TEXT NOT NULL,
    subject TEXT NOT NULL,
    saved_at INTEGER NOT NULL,
    saved_by TEXT,                     -- Tailscale-User-Login of the request, when there was one
    error TEXT
  );
  -- The owner's corrections ("that wasn't important"), kept with enough context to tune the rules later.
  CREATE TABLE IF NOT EXISTS mail_feedback (
    id INTEGER PRIMARY KEY,
    item_id INTEGER REFERENCES mail_items(id) ON DELETE SET NULL,
    message_id TEXT NOT NULL,
    from_name TEXT NOT NULL,
    from_addr TEXT NOT NULL,
    subject TEXT NOT NULL,
    category TEXT,
    bulk INTEGER NOT NULL,
    automated INTEGER NOT NULL,
    model_priority TEXT,
    confidence TEXT,
    priority_was TEXT,
    priority_should TEXT NOT NULL,     -- high | normal | low
    why_was TEXT,
    note TEXT,
    given_by TEXT,                     -- Tailscale-User-Login, when there was one
    created_at INTEGER NOT NULL
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS mail_fts USING fts5(subject, people, summary, snippet, tokenize = 'unicode61 remove_diacritics 2');
`;

export type ItemRow = {
  id: number; message_id: string; account: string; thread_key: string; in_reply_to: string | null; references_json: string;
  from_name: string; from_addr: string; reply_to_json: string; to_json: string; cc_json: string; subject: string;
  sent_at: number | null; received_at: number; snippet: string; size: number; attachments_json: string; has_calendar: number;
  bulk: number; auth_failed: number; automated: number; truncated: number; backfill: number;
  priority: string | null; model_priority: string | null; confidence: string | null; why: string | null; corrected_at: number | null; category: string | null; summary: string | null; about: string | null; needs_reply: number | null; dates_json: string | null;
  triage_status: string; triage_by: string | null; triage_attempts: number; triage_error: string | null; triaged_at: number | null;
  notified_at: number | null; created_at: number;
  seen: number | null; seen_at: number | null; done_at: number | null; done_by: string | null;
  /** 1: The owner sent it (a copy came from a Sent folder). Never triaged, notified or listed as new mail. */
  sent: number;
};
export type SourceRow = { item_id: number; account: string; mailbox: string; uidvalidity: number; uid: number; added_at: number };
export type Source = Omit<SourceRow, "item_id" | "added_at">;

/** Columns added after a table first shipped: CREATE TABLE IF NOT EXISTS won't add them. */
const ADDED_COLUMNS: Record<string, Record<string, string>> = {
  mail_items: {
    automated: "INTEGER NOT NULL DEFAULT 0", model_priority: "TEXT", confidence: "TEXT", why: "TEXT", corrected_at: "INTEGER",
    seen: "INTEGER", seen_at: "INTEGER", done_at: "INTEGER", done_by: "TEXT", sent: "INTEGER NOT NULL DEFAULT 0",
  },
};

export function createMailTables(db: Database): void {
  db.exec(SCHEMA);
  for (const [table, cols] of Object.entries(ADDED_COLUMNS)) {
    const have = new Set((db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(c => c.name));
    for (const [col, type] of Object.entries(cols)) if (!have.has(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
  }
}

/** A stable id for a message that has no Message-ID: copies in two inboxes still match. */
export function messageKey(p: ParsedMail, src: Source): string {
  if (p.messageId) return p.messageId;
  const basis = p.date !== null ? `${p.from?.address ?? ""}\n${p.date}\n${p.subject}` : `${src.account}\n${src.mailbox}\n${src.uidvalidity}\n${src.uid}`;
  return `<h.${createHash("sha256").update(basis).digest("hex").slice(0, 32)}@no-message-id>`;
}

const people = (ps: Person[]) => ps.map(p => `${p.name} ${p.address}`).join(" ");

/** Read state from the mailboxes: an item is read when any IMAP copy is, gone when every IMAP
    copy has left the inbox, unread otherwise. */
export type SeenState = "unread" | "read" | "gone";
const SEEN_CODE: Record<SeenState, number> = { unread: 0, read: 1, gone: 2 };

/** Categories that count as handled once the owner has opened the message (or archived it): login
    codes, sign-in links, "new sign-in" alerts. */
export const AUTO_DONE_CATEGORIES = ["security"];

export type IngestResult =
  | { kind: "repeat"; itemId: number }                     // this exact source was seen before
  | { kind: "copy"; itemId: number; newCalendar: boolean } // same message, another inbox
  | { kind: "new"; itemId: number };

/** A subject without Re:/Fwd: prefixes, lowercased: how a reply is matched to the mail it answers when threads are missing. */
export const plainSubject = (s: string | null | undefined): string => (s ?? "").replace(/^(\s*(re|fwd?|aw)\s*:\s*)+/i, "").replace(/\s+/g, " ").trim().toLowerCase();

export class MailStore {
  constructor(private db: Database, private now: () => number = Date.now) {
    createMailTables(db);
  }

  // ---- accounts and cursors ----

  setAccounts(accounts: AccountInfo[]): void {
    const t = this.now();
    this.db.transaction(() => {
      for (const a of accounts) {
        this.db.query(`INSERT INTO mail_accounts (id, kind, label, address, updated_at) VALUES ($id, $kind, $label, $address, $t)
          ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, label = excluded.label, address = excluded.address, updated_at = excluded.updated_at`)
          .run({ id: a.id, kind: a.kind, label: a.label, address: a.address, t });
      }
    })();
  }

  setStates(states: AccountState[]): void {
    for (const s of states) {
      this.db.query("UPDATE mail_accounts SET state = $state, state_since = $since, last_error = $err WHERE id = $id")
        .run({ id: s.id, state: s.state, since: s.since, err: s.lastError ?? null });
    }
  }

  accounts(): { id: string; kind: string; label: string; address: string; state: string | null; state_since: number | null; last_error: string | null }[] {
    return this.db.query("SELECT id, kind, label, address, state, state_since, last_error FROM mail_accounts ORDER BY id").all() as never;
  }

  account(id: string) {
    return this.accounts().find(a => a.id === id) ?? null;
  }

  cursors(): Cursor[] {
    return this.db.query("SELECT account, mailbox, uidvalidity, uid FROM mail_cursors").all() as Cursor[];
  }

  private advance(src: Source): void {
    this.db.query(`INSERT INTO mail_cursors (account, mailbox, uidvalidity, uid, updated_at) VALUES ($account, $mailbox, $uidvalidity, $uid, $t)
      ON CONFLICT(account, mailbox) DO UPDATE SET
        uid = CASE WHEN mail_cursors.uidvalidity = excluded.uidvalidity THEN max(mail_cursors.uid, excluded.uid) ELSE excluded.uid END,
        uidvalidity = excluded.uidvalidity, updated_at = excluded.updated_at`)
      .run({ ...src, t: this.now() });
  }

  // ---- items ----

  /** Stores one copy of a message. Dedupes by source, then by Message-ID. */
  ingest(src: Source, p: ParsedMail, meta: { receivedAt: number; size: number; backfill: boolean; truncated: boolean; snippet: string; seen?: boolean; sent?: boolean }): IngestResult {
    return this.db.transaction((): IngestResult => {
      const seen = this.db.query("SELECT item_id FROM mail_sources WHERE account = $account AND mailbox = $mailbox AND uidvalidity = $uidvalidity AND uid = $uid")
        .get(src) as { item_id: number } | null;
      if (seen) {
        this.advance(src);
        return { kind: "repeat", itemId: seen.item_id };
      }
      const key = messageKey(p, src);
      const existing = this.db.query("SELECT id, has_calendar, attachments_json, truncated FROM mail_items WHERE message_id = $key").get({ key }) as
        { id: number; has_calendar: number; attachments_json: string; truncated: number } | null;
      const t = this.now();
      if (existing) {
        this.db.query("INSERT INTO mail_sources (item_id, account, mailbox, uidvalidity, uid, added_at) VALUES ($id, $account, $mailbox, $uidvalidity, $uid, $t)")
          .run({ id: existing.id, ...src, t });
        const newCalendar = !existing.has_calendar && p.calendar.length > 0;
        // A fuller copy (e.g. one that wasn't cut to its header) improves what we show.
        const atts = JSON.parse(existing.attachments_json) as unknown[];
        if (p.attachments.length > atts.length || newCalendar || (existing.truncated && !meta.truncated)) {
          this.db.query("UPDATE mail_items SET attachments_json = $a, has_calendar = max(has_calendar, $c), truncated = min(truncated, $tr) WHERE id = $id")
            .run({ a: JSON.stringify(p.attachments), c: p.calendar.length > 0 ? 1 : 0, tr: meta.truncated ? 1 : 0, id: existing.id });
        }
        // A copy in Sent: the owner wrote it (to themselves, or to another of their accounts). Nothing to answer.
        if (meta.sent) this.db.query("UPDATE mail_items SET sent = 1, needs_reply = 0 WHERE id = $id").run({ id: existing.id });
        // Read if any copy is.
        if (meta.seen !== undefined) {
          this.db.query(`UPDATE mail_items SET seen = CASE WHEN $s = 1 THEN 1 WHEN seen IS NULL THEN 0 ELSE seen END,
              seen_at = CASE WHEN $s = 1 AND coalesce(seen, 0) = 0 THEN $t ELSE seen_at END WHERE id = $id`)
            .run({ s: meta.seen ? 1 : 0, t, id: existing.id });
        }
        this.advance(src);
        return { kind: "copy", itemId: existing.id, newCalendar };
      }
      const row = this.db.query(`INSERT INTO mail_items (
          message_id, account, thread_key, in_reply_to, references_json, from_name, from_addr, reply_to_json, to_json, cc_json, subject,
          sent_at, received_at, snippet, size, attachments_json, has_calendar, bulk, auth_failed, automated, truncated, backfill, created_at, seen, seen_at,
          sent, triage_status, triage_by, triaged_at, category, needs_reply)
        VALUES ($key, $account, $thread, $inReplyTo, $refs, $fromName, $fromAddr, $replyTo, $to, $cc, $subject,
          $sentAt, $receivedAt, $snippet, $size, $atts, $cal, $bulk, $auth, $automated, $truncated, $backfill, $t, $seen, $seenAt,
          $sent, $triage, $triageBy, $triagedAt, $category, $needsReply) RETURNING id`)
        .get({
          key, account: src.account, thread: p.references[0] ?? p.inReplyTo ?? key, inReplyTo: p.inReplyTo, refs: JSON.stringify(p.references),
          fromName: p.from?.name ?? "", fromAddr: p.from?.address ?? "", replyTo: JSON.stringify(p.replyTo), to: JSON.stringify(p.to), cc: JSON.stringify(p.cc),
          subject: p.subject, sentAt: p.date, receivedAt: meta.receivedAt, snippet: meta.snippet, size: meta.size, atts: JSON.stringify(p.attachments),
          cal: p.calendar.length > 0 ? 1 : 0, bulk: p.bulk ? 1 : 0, auth: p.authFailed ? 1 : 0, automated: p.automated ? 1 : 0, truncated: meta.truncated ? 1 : 0, backfill: meta.backfill ? 1 : 0, t,
          seen: meta.seen === undefined ? null : meta.seen ? 1 : 0, seenAt: meta.seen ? t : null,
          // Sent mail isn't triaged: it's the owner's own words, kept so the agents can see what they said.
          sent: meta.sent ? 1 : 0, triage: meta.sent ? "done" : "pending", triageBy: meta.sent ? "rules" : null, triagedAt: meta.sent ? t : null,
          category: meta.sent ? "sent" : null, needsReply: meta.sent ? 0 : null,
        }) as { id: number };
      this.db.query("INSERT INTO mail_sources (item_id, account, mailbox, uidvalidity, uid, added_at) VALUES ($id, $account, $mailbox, $uidvalidity, $uid, $t)")
        .run({ id: row.id, ...src, t });
      this.db.query("INSERT INTO mail_fts (rowid, subject, people, summary, snippet) VALUES ($id, $subject, $people, '', $snippet)")
        .run({ id: row.id, subject: p.subject, people: people([...(p.from ? [p.from] : []), ...p.to, ...p.cc]), snippet: meta.snippet });
      this.advance(src);
      return { kind: "new", itemId: row.id };
    })();
  }

  item(id: number): ItemRow | null {
    return (this.db.query("SELECT * FROM mail_items WHERE id = $id").get({ id }) as ItemRow) ?? null;
  }

  sources(itemId: number): SourceRow[] {
    return this.db.query("SELECT * FROM mail_sources WHERE item_id = $id ORDER BY added_at").all({ id: itemId }) as SourceRow[];
  }

  pendingTriage(limit = 200): ItemRow[] {
    return this.db.query("SELECT * FROM mail_items WHERE triage_status = 'pending' ORDER BY id LIMIT $limit").all({ limit }) as ItemRow[];
  }

  saveTriage(id: number, d: Decision, by: "local" | "rules", status: "done" | "fallback", error: string | null = null): void {
    const t = d.triage;
    this.db.transaction(() => {
      // A priority the owner set themselves stays.
      this.db.query(`UPDATE mail_items SET priority = CASE WHEN corrected_at IS NULL THEN $priority ELSE priority END,
          model_priority = $modelPriority, confidence = $confidence, why = $why, category = $category, summary = $summary, about = $about,
          needs_reply = $needsReply, dates_json = $dates, triage_status = $status, triage_by = $by, triage_error = $error, triaged_at = $t
        WHERE id = $id`)
        .run({ id, priority: t.priority, modelPriority: d.modelPriority, confidence: t.confidence, why: d.why, category: t.category,
          summary: t.summary, about: t.about, needsReply: t.needs_reply ? 1 : 0,
          dates: JSON.stringify(t.dates), status, by, error, t: this.now() });
      this.db.query("UPDATE mail_fts SET summary = $summary WHERE rowid = $id").run({ id, summary: t.summary });
    })();
  }

  triageFailed(id: number, error: string): number {
    const r = this.db.query("UPDATE mail_items SET triage_attempts = triage_attempts + 1, triage_error = $error WHERE id = $id RETURNING triage_attempts")
      .get({ id, error: error.slice(0, 300) }) as { triage_attempts: number } | null;
    return r?.triage_attempts ?? 0;
  }

  markNotified(id: number): void {
    this.db.query("UPDATE mail_items SET notified_at = $t WHERE id = $id").run({ id, t: this.now() });
  }

  notifiedSince(since: number): number {
    return (this.db.query("SELECT count(*) AS n FROM mail_items WHERE notified_at > $since").get({ since }) as { n: number }).n;
  }

  /** The owner's correction: stored for tuning, and it becomes the item's priority. */
  feedback(id: number, should: Priority, note: string | null, givenBy: string | null): ItemRow | null {
    return this.db.transaction(() => {
      const r = this.item(id);
      if (!r) return null;
      this.db.query(`INSERT INTO mail_feedback (item_id, message_id, from_name, from_addr, subject, category, bulk, automated, model_priority,
          confidence, priority_was, priority_should, why_was, note, given_by, created_at)
        VALUES ($id, $mid, $fromName, $fromAddr, $subject, $category, $bulk, $automated, $modelPriority, $confidence, $was, $should, $why, $note, $by, $t)`)
        .run({ id, mid: r.message_id, fromName: r.from_name, fromAddr: r.from_addr, subject: r.subject, category: r.category, bulk: r.bulk,
          automated: r.automated, modelPriority: r.model_priority, confidence: r.confidence, was: r.priority, should, why: r.why, note, by: givenBy, t: this.now() });
      this.db.query("UPDATE mail_items SET priority = $should, corrected_at = $t WHERE id = $id").run({ id, should, t: this.now() });
      return this.item(id);
    })();
  }

  /** Newest first, or with order "priority" high → normal → low (untriaged counts as normal), newest
      first within each. Nothing is ever left out for being low. `q` searches subject, people,
      summary and snippet (word prefixes, all must match). */
  list(f: { q?: string; account?: string; priority?: string; needsReply?: boolean; before?: number; limit?: number; order?: "time" | "priority"; offset?: number; folder?: "inbox" | "sent" | "all" }): ItemRow[] {
    const where: string[] = [];
    const args: Record<string, string | number> = {};
    // Received mail unless asked: what the owner sent stays out of the inbox views.
    if (f.folder !== "all") where.push(f.folder === "sent" ? "sent = 1" : "sent = 0");
    if (f.q) {
      const words = f.q.match(/[\p{L}\p{N}]+/gu)?.slice(0, 8) ?? [];
      if (words.length === 0) return [];
      where.push("id IN (SELECT rowid FROM mail_fts WHERE mail_fts MATCH $q)");
      args.q = words.map(w => `"${w}"*`).join(" AND ");
    }
    if (f.account) { where.push("(account = $account OR id IN (SELECT item_id FROM mail_sources WHERE account = $account))"); args.account = f.account; }
    if (f.priority) { where.push("priority = $priority"); args.priority = f.priority; }
    if (f.needsReply) where.push("needs_reply = 1");
    if (f.before && f.order !== "priority") { where.push("id < $before"); args.before = f.before; }
    args.limit = Math.min(Math.max(f.limit ?? 50, 1), 200);
    args.offset = f.order === "priority" ? Math.min(Math.max(f.offset ?? 0, 0), 100_000) : 0;
    const order = f.order === "priority"
      ? "CASE priority WHEN 'high' THEN 0 WHEN 'low' THEN 2 ELSE 1 END, id DESC"
      : "id DESC";
    return this.db.query(`SELECT * FROM mail_items ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY ${order} LIMIT $limit OFFSET $offset`)
      .all(args) as ItemRow[];
  }

  // ---- read state and Done ----

  /** The IMAP copies of mail received since `since`, to ask the mail service which are read. */
  seenSources(since: number): SourceRow[] {
    return this.db.query(`SELECT s.* FROM mail_sources s JOIN mail_items i ON i.id = s.item_id
        LEFT JOIN mail_accounts a ON a.id = s.account
      WHERE i.received_at > $since AND i.sent = 0 AND coalesce(a.kind, 'imap') = 'imap' ORDER BY s.account, s.mailbox, s.uidvalidity, s.uid`)
      .all({ since }) as SourceRow[];
  }

  /** Records what the mailboxes say. Returns whether anything about the item changed. Going back
      to unread (the owner marked it unread in Mail) undoes an automatic Done. */
  setSeen(id: number, state: SeenState): boolean {
    return this.db.transaction(() => {
      const r = this.item(id);
      if (!r) return false;
      const code = SEEN_CODE[state];
      if (r.seen === code) return this.autoDone(id);
      const t = this.now();
      this.db.query("UPDATE mail_items SET seen = $code, seen_at = CASE WHEN $code = 0 THEN NULL ELSE coalesce(seen_at, $t) END WHERE id = $id")
        .run({ code, t, id });
      if (code === 0 && r.done_by === "read") this.db.query("UPDATE mail_items SET done_at = NULL, done_by = NULL WHERE id = $id").run({ id });
      this.autoDone(id);
      return true;
    })();
  }

  /** Done on its own: a security notice or login code they have opened (or archived) in Mail.
      Never one the owner undid by hand. Returns whether it was marked now. */
  autoDone(id: number): boolean {
    const cats = AUTO_DONE_CATEGORIES.map(c => `'${c}'`).join(", ");
    const r = this.db.query(`UPDATE mail_items SET done_at = $t, done_by = 'read'
      WHERE id = $id AND seen IN (1, 2) AND category IN (${cats}) AND done_at IS NULL AND done_by IS NULL RETURNING id`)
      .get({ id, t: this.now() });
    return r !== null;
  }

  /** The owner replied: received mail in that thread from before their reply (and any message their reply
      names in In-Reply-To or References, wherever it is threaded) is done, by 'replied'. Arrival
      times are whole seconds (IMAP INTERNALDATE), so "before" is strict: mail in the same second
      as their reply stays open unless the reply names it. Never one they undid by hand. Call it
      for a sent item when it is stored, and for received mail too (their reply may come in first).
      Returns the ids marked now. */
  markReplied(id: number): number[] {
    const r = this.item(id);
    if (!r) return [];
    const t = this.now();
    const done: number[] = [];
    if (r.sent) {
      const answers = [r.in_reply_to, ...(JSON.parse(r.references_json) as string[])].filter((x): x is string => !!x).slice(-50);
      const at = Math.min(r.sent_at ?? r.received_at, t);
      done.push(...(this.db.query(`UPDATE mail_items SET done_at = $at, done_by = 'replied'
        WHERE sent = 0 AND done_at IS NULL AND done_by IS NULL
          AND ((thread_key = $thread AND received_at < $before) OR message_id IN (SELECT value FROM json_each($answers))) RETURNING id`)
        .all({ at, before: r.received_at, thread: r.thread_key, answers: JSON.stringify(answers) }) as { id: number }[]).map(x => x.id));
      // No thread headers (a fresh message, or a client that drops them): same subject to the sender, within two weeks.
      const to = new Set((JSON.parse(r.to_json) as { address?: string }[]).map(a => (a.address ?? "").toLowerCase()).filter(Boolean));
      const subj = plainSubject(r.subject);
      if (to.size && subj) {
        const cands = this.db.query(`SELECT id, from_addr, subject FROM mail_items WHERE sent = 0 AND done_at IS NULL AND done_by IS NULL
          AND received_at < $before AND received_at > $since`).all({ before: r.received_at, since: r.received_at - 14 * 86_400_000 }) as { id: number; from_addr: string; subject: string }[];
        for (const c of cands) {
          if (!to.has(c.from_addr.toLowerCase()) || plainSubject(c.subject) !== subj) continue;
          this.db.query("UPDATE mail_items SET done_at = $at, done_by = 'replied' WHERE id = $id").run({ at, id: c.id });
          done.push(c.id);
        }
      }
      return done;
    }
    if (r.done_at || r.done_by) return [];
    let reply = this.db.query(`SELECT coalesce(sent_at, received_at) AS at FROM mail_items
      WHERE sent = 1 AND ((thread_key = $thread AND received_at > $received) OR in_reply_to = $mid OR EXISTS (SELECT 1 FROM json_each(references_json) WHERE value = $mid))
      ORDER BY received_at LIMIT 1`).get({ thread: r.thread_key, received: r.received_at, mid: r.message_id }) as { at: number } | null;
    if (!reply && r.from_addr) {
      const subj = plainSubject(r.subject);
      const from = r.from_addr.toLowerCase();
      const sents = subj ? this.db.query(`SELECT coalesce(sent_at, received_at) AS at, to_json, subject FROM mail_items
        WHERE sent = 1 AND received_at > $received AND received_at < $until ORDER BY received_at`).all({ received: r.received_at, until: r.received_at + 14 * 86_400_000 }) as { at: number; to_json: string; subject: string }[] : [];
      reply = sents.find(s => plainSubject(s.subject) === subj && (JSON.parse(s.to_json) as { address?: string }[]).some(a => (a.address ?? "").toLowerCase() === from)) ?? null;
    }
    if (!reply) return [];
    this.db.query("UPDATE mail_items SET done_at = $at, done_by = 'replied' WHERE id = $id AND done_at IS NULL AND done_by IS NULL").run({ at: Math.min(reply.at, t), id });
    return [id];
  }

  /** The owner replied to these mails: their open reply tasks are done. A task counts when it came from
      the mail (source mail, source_ref "<id>" or "mail:<id>"), or it is a "Reply to / Respond to /
      Answer / Email / Write back to" task that names the sender or the subject. Returns task ids. */
  closeReplyTasks(mailIds: number[]): number[] {
    const closed: number[] = [];
    for (const mid of mailIds) {
      const m = this.item(mid);
      if (!m) continue;
      const first = ((m.from_name || "").trim().toLowerCase().split(/\s+/)[0] ?? "").replace(/[^\p{L}\p{N}]/gu, "");
      const subj = plainSubject(m.subject);
      let rows: { id: number; title: string; note: string | null; source: string; source_ref: string | null }[] = [];
      try { rows = this.db.query("SELECT * FROM tasks WHERE status = 'open'").all() as typeof rows; } catch { return closed; } // no tasks table (a bare mail database)
      for (const k of rows) {
        const ref = (k.source_ref ?? "").trim();
        const linked = k.source === "mail" && (ref === String(mid) || ref === `mail:${mid}`);
        const title = k.title.toLowerCase();
        const replyish = /^(reply|respond|answer|email|e-mail|write back|text back)\b/.test(title);
        const named = replyish && ((first.length >= 3 && new RegExp(`\\b${first.replace(/[^\p{L}\p{N}]/gu, "")}\\b`, "u").test(title)) || (subj.length >= 4 && title.includes(subj)));
        if (!linked && !named) continue;
        const t = this.now();
        this.db.query("INSERT INTO tasks_history (task_id, action, before_json, at) VALUES ($id, 'update', $b, $t)").run({ id: k.id, b: JSON.stringify(k), t });
        this.db.query("UPDATE tasks SET status = 'done', done_at = $t, updated_at = $t WHERE id = $id AND status = 'open'").run({ id: k.id, t });
        closed.push(k.id);
      }
    }
    return closed;
  }

  /** The owner's Done (on) or undo (off). Undoing keeps it from being auto-done again. */
  setDone(id: number, on: boolean): ItemRow | null {
    if (on) this.db.query("UPDATE mail_items SET done_at = $t, done_by = 'owner' WHERE id = $id").run({ id, t: this.now() });
    else this.db.query("UPDATE mail_items SET done_at = NULL, done_by = 'kept' WHERE id = $id").run({ id });
    return this.item(id);
  }

  recordDraft(d: { itemId: number | null; account: string; folder: string | null; messageId: string | null; to: unknown; subject: string; savedBy: string | null; error: string | null }): number {
    const r = this.db.query(`INSERT INTO mail_drafts (item_id, account, folder, message_id, to_json, subject, saved_at, saved_by, error)
      VALUES ($itemId, $account, $folder, $messageId, $to, $subject, $t, $savedBy, $error) RETURNING id`)
      .get({ ...d, to: JSON.stringify(d.to), t: this.now() }) as { id: number };
    return r.id;
  }
}
