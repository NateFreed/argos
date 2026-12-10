// IMAP for one account: a watcher per mailbox (IDLE, reconnect with backoff, catch up by UID)
// and an on-demand session for fetching a message, reading flags and saving a draft.
// Read-only by construction: mailboxes are opened with EXAMINE, fetches use BODY.PEEK, and the
// command firewall in guard.ts refuses anything that could change or move mail.

import { ImapFlow, type ImapFlowOptions } from "imapflow";
import { encodePath } from "imapflow/lib/tools.js";
import type { AccountState, DraftInput, DraftResult, FlagsResult, NewMessage } from "../protocol";
import { GMAIL, type ImapAccount } from "./creds";
import { buildDraft } from "./draft";
import { ForbiddenCommand, guardClient } from "./guard";

export type ImapOptions = {
  log: (m: string) => void;
  /** Reconnect delay doubles from min to max; reset after a connection lasted a minute. */
  backoffMinMs?: number;
  backoffMaxMs?: number;
  /** Messages up to this size are sent whole; bigger ones as their header only. */
  maxInline?: number;
  /** The largest message `fetch` hands back. */
  maxFetch?: number;
  /** On a mailbox's first sync, send the last few days (at most backfillMax messages). */
  backfillDays?: number;
  backfillMax?: number;
  /** IDLE is restarted this often (Gmail drops an IDLE after ~30 min of silence). */
  maxIdleTimeMs?: number;
  /** How long the on-demand session stays open after its last use. */
  sessionIdleMs?: number;
  now?: () => number;
  /** Extra imapflow options (tests: timeouts). */
  clientOptions?: Partial<ImapFlowOptions>;
  onBlocked?: (e: ForbiddenCommand) => void;
};

type Cursor = { uidvalidity: number; uid: number };

function makeClient(acct: ImapAccount, opts: ImapOptions, isDrafts: (client: ImapFlow, path: string) => boolean, extra: Partial<ImapFlowOptions> = {}): ImapFlow {
  const client = new ImapFlow({
    host: acct.host,
    port: acct.port,
    secure: !acct.insecure,
    doSTARTTLS: acct.insecure ? false : undefined,
    auth: { user: acct.user, pass: acct.pass },
    logger: false,
    emitLogs: false,
    clientInfo: { name: "argos-mail" },
    disableCompression: true,
    maxIdleTime: opts.maxIdleTimeMs ?? 4 * 60_000,
    // IDLE a second after the last command, so new mail is pushed to us almost at once.
    autoIdleDelay: 1_000,
    connectionTimeout: 30_000,
    greetingTimeout: 16_000,
    socketTimeout: 10 * 60_000,
    tls: { rejectUnauthorized: true, minVersion: "TLSv1.2" },
    ...extra,
    ...opts.clientOptions,
  } as ImapFlowOptions);
  // An unhandled 'error' would end the process; the 'close' that follows is what we act on.
  client.on("error", (e: Error) => opts.log(`${acct.id}: ${e.message}`));
  return guardClient(client as unknown as { exec: (c: string, a?: unknown, o?: unknown) => Promise<unknown> }, p => isDrafts(client, p), opts.onBlocked) as unknown as ImapFlow;
}

const neverDrafts = () => false;

/** Watches one mailbox. Fetches only while a subscriber (the hub) has said where it is. */
export class MailboxWatcher {
  state: AccountState;
  /** undefined: nobody subscribed yet. null: subscribed, first sync of this mailbox. */
  private cursor: Cursor | null | undefined = undefined;
  private client: ImapFlow | null = null;
  private stopped = false;
  private wake: (() => void) | null = null;
  private syncing: Promise<void> | null = null;
  private again = false;
  private loopDone: Promise<void> | null = null;

  constructor(
    private acct: ImapAccount,
    readonly mailbox: string,
    private opts: ImapOptions,
    private deliver: (m: NewMessage) => Promise<void>,
    private onState: (s: AccountState) => void,
    /** "sent": the account's Sent folder (what the owner wrote). */
    readonly role?: "sent",
  ) {
    this.state = { id: acct.id, state: "stopped", since: this.now() };
  }

  private now() { return (this.opts.now ?? Date.now)(); }

  private setState(state: AccountState["state"], extra: Partial<AccountState> = {}) {
    this.state = { id: this.acct.id, state, since: this.now(), ...(this.state.lastMessageAt ? { lastMessageAt: this.state.lastMessageAt } : {}), ...extra };
    this.onState(this.state);
  }

  start(): void {
    this.stopped = false;
    this.loopDone = this.loop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.wake?.();
    const c = this.client;
    if (c) await c.logout().catch(() => c.close());
    await this.loopDone;
    this.setState("stopped");
  }

  /** The hub's position; null means "first time: send the last few days", undefined "nobody
      is listening: don't fetch". */
  setCursor(c: Cursor | null | undefined): void {
    this.cursor = c;
    this.requestSync();
  }

  /** Drops the connection (tests: as if the network went away). */
  dropConnection(): void {
    this.client?.close();
  }

  private async loop(): Promise<void> {
    const min = this.opts.backoffMinMs ?? 2_000;
    const max = this.opts.backoffMaxMs ?? 5 * 60_000;
    let attempt = 0;
    while (!this.stopped) {
      const started = this.now();
      let error: string | undefined;
      try {
        await this.session();
      } catch (e) {
        error = (e as Error).message || String(e);
        // imapflow puts the server's answer on authenticationFailed / responseText.
        const x = e as { authenticationFailed?: boolean; responseText?: string };
        if (x.authenticationFailed) error = `login refused${x.responseText ? `: ${x.responseText}` : ""}`;
      }
      if (this.stopped) break;
      if (this.now() - started > 60_000) attempt = 0;
      const delay = Math.min(max, min * 2 ** attempt) * (0.8 + Math.random() * 0.4);
      attempt++;
      this.opts.log(`${this.acct.id}/${this.mailbox}: disconnected${error ? ` (${error})` : ""}; retry in ${Math.round(delay / 1000)} s`);
      this.setState("backoff", { retryAt: this.now() + delay, ...(error ? { lastError: error } : {}) });
      await new Promise<void>(res => {
        const t = setTimeout(res, delay);
        this.wake = () => { clearTimeout(t); res(); };
      });
      this.wake = null;
    }
  }

  private async session(): Promise<void> {
    this.setState("connecting");
    const client = makeClient(this.acct, this.opts, neverDrafts);
    const closed = new Promise<void>(res => client.once("close", () => res()));
    try {
      await client.connect();
      // EXAMINE, not SELECT: the server itself then refuses any flag change. No lock is held,
      // because imapflow only IDLEs on a connection nobody has locked.
      await client.mailboxOpen(this.mailbox, { readOnly: true });
    } catch (e) {
      client.close();
      throw e;
    }
    this.client = client;
    this.setState("watching");
    this.opts.log(`${this.acct.id}/${this.mailbox}: watching (UIDVALIDITY ${client.mailbox && Number(client.mailbox.uidValidity)})`);
    client.on("exists", () => this.requestSync());
    this.requestSync();
    await closed;
    this.client = null;
    await this.syncing?.catch(() => {});
  }

  requestSync(): void {
    if (this.syncing) { this.again = true; return; }
    this.syncing = (async () => {
      do {
        this.again = false;
        try { await this.sync(); } catch (e) { this.opts.log(`${this.acct.id}/${this.mailbox}: sync failed: ${(e as Error).message}`); }
      } while (this.again && this.client && !this.stopped);
    })().finally(() => { this.syncing = null; });
  }

  private async sync(): Promise<void> {
    const client = this.client;
    if (!client || this.cursor === undefined || !client.mailbox) return;
    const uidvalidity = Number(client.mailbox.uidValidity);
    const uidNextAtOpen = Number(client.mailbox.uidNext || 1);
    let uids: number[];
    let backfill = false;
    const cur = this.cursor;
    if (!cur || cur.uidvalidity !== uidvalidity) {
      backfill = true;
      const since = new Date(this.now() - (this.opts.backfillDays ?? 2) * 86_400_000);
      const found = (await client.search({ since }, { uid: true })) || [];
      uids = found.map(Number).sort((a, b) => a - b).slice(-(this.opts.backfillMax ?? 50));
      if (cur && cur.uidvalidity !== uidvalidity) this.opts.log(`${this.acct.id}/${this.mailbox}: UIDVALIDITY changed (${cur.uidvalidity} -> ${uidvalidity}); resending the last few days`);
      // From here on, only mail after what is in the mailbox now counts as new.
      this.cursor = { uidvalidity, uid: Math.max(uidNextAtOpen - 1, uids.at(-1) ?? 0, 0) };
    } else {
      // n:* always includes the newest message, even when its UID is below n.
      const found = (await client.search({ uid: `${cur.uid + 1}:*` }, { uid: true })) || [];
      uids = found.map(Number).filter(u => u > cur.uid).sort((a, b) => a - b);
    }
    if (uids.length === 0) return;

    const maxInline = this.opts.maxInline ?? 8 * 1024 * 1024;
    const metas = new Map<number, { size: number; internalDate: number; seen: boolean }>();
    // FLAGS only reads the flags; with BODY.PEEK below, nothing here marks a message read.
    for await (const m of client.fetch(uids.join(","), { uid: true, size: true, internalDate: true, flags: true }, { uid: true })) {
      metas.set(Number(m.uid), { size: Number(m.size ?? 0), internalDate: m.internalDate ? new Date(m.internalDate).getTime() : this.now(), seen: !!m.flags?.has("\\Seen") });
    }
    for (const uid of uids) {
      if (this.client !== client) return; // connection dropped: the next session carries on from the cursor
      const meta = metas.get(uid);
      if (!meta) continue; // expunged in the meantime
      let raw: Buffer | undefined;
      let truncated = false;
      if (meta.size <= maxInline) {
        const m = await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
        raw = m ? (m.source as Buffer) : undefined;
      } else {
        const m = await client.fetchOne(String(uid), { uid: true, headers: true }, { uid: true });
        raw = m ? (m.headers as Buffer) : undefined;
        truncated = true;
      }
      if (!raw) continue;
      await this.deliver({
        type: "message", account: this.acct.id, mailbox: this.mailbox, uidvalidity, uid,
        receivedAt: meta.internalDate, size: meta.size, backfill, seen: meta.seen, raw: raw.toString("base64"), ...(truncated ? { truncated } : {}),
        ...(this.role ? { role: this.role } : {}),
      });
      if (!backfill) this.cursor = { uidvalidity, uid };
      this.state.lastMessageAt = this.now();
    }
  }
}

/** A second connection, opened when the hub asks for a message or saves a draft, and closed
    after a couple of idle minutes, so requests never disturb the watchers' IDLE. */
export class ImapSession {
  private client: ImapFlow | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private drafts: string | null = null;

  constructor(private acct: ImapAccount, private opts: ImapOptions) {}

  private run<T>(fn: (c: ImapFlow) => Promise<T>): Promise<T> {
    const next = this.queue.then(async () => {
      if (this.idleTimer) clearTimeout(this.idleTimer);
      try {
        if (!this.client || !this.client.usable) {
          const c = makeClient(this.acct, this.opts, (client, p) => this.drafts !== null && (p === this.drafts || p === encodePath(client, this.drafts)), { disableAutoIdle: true });
          c.once("close", () => { if (this.client === c) this.client = null; });
          await c.connect();
          this.client = c;
        }
        return await fn(this.client);
      } finally {
        this.idleTimer = setTimeout(() => this.close(), this.opts.sessionIdleMs ?? 120_000);
      }
    });
    this.queue = next.catch(() => {});
    return next;
  }

  close(): void {
    const c = this.client;
    this.client = null;
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    if (c) c.logout().catch(() => c.close());
  }

  fetchSource(mailbox: string, uidvalidity: number, uid: number): Promise<Buffer> {
    return this.run(async c => {
      const lock = await c.getMailboxLock(mailbox, { readOnly: true });
      try {
        if (!c.mailbox || Number(c.mailbox.uidValidity) !== uidvalidity) throw new Error("uidvalidity_changed");
        const meta = await c.fetchOne(String(uid), { uid: true, size: true }, { uid: true });
        if (!meta) throw new Error("not_found");
        if (Number(meta.size) > (this.opts.maxFetch ?? 40 * 1024 * 1024)) throw new Error("too_large");
        const m = await c.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
        if (!m || !m.source) throw new Error("not_found");
        return m.source as Buffer;
      } finally {
        lock.release();
      }
    });
  }

  /** Which of these UIDs are read (\Seen) and which are gone from the mailbox. A FETCH of FLAGS
      on a mailbox opened read-only (EXAMINE): it looks, and changes nothing. */
  flags(mailbox: string, uidvalidity: number, uids: number[]): Promise<FlagsResult> {
    return this.run(async c => {
      const lock = await c.getMailboxLock(mailbox, { readOnly: true });
      try {
        if (!c.mailbox || Number(c.mailbox.uidValidity) !== uidvalidity) throw new Error("uidvalidity_changed");
        const seen: number[] = [];
        const present = new Set<number>();
        if (uids.length) {
          for await (const m of c.fetch(uids.join(","), { uid: true, flags: true }, { uid: true })) {
            const uid = Number(m.uid);
            present.add(uid);
            if (m.flags?.has("\\Seen")) seen.push(uid);
          }
        }
        return { seen: seen.sort((a, b) => a - b), missing: uids.filter(u => !present.has(u)) };
      } finally {
        lock.release();
      }
    });
  }

  /** The Sent folder to watch: the account's `sent`, else the folder flagged \Sent; null for none. */
  sentPath(): Promise<string | null> {
    if (this.acct.sent === "none") return Promise.resolve(null);
    if (this.acct.sent) return Promise.resolve(this.acct.sent);
    return this.run(async c => (await c.list()).find(b => b.specialUse === "\\Sent")?.path ?? null);
  }

  private async draftsPath(c: ImapFlow): Promise<string> {
    if (this.acct.drafts) return this.acct.drafts;
    const boxes = await c.list();
    return boxes.find(b => b.specialUse === "\\Drafts")?.path ?? (this.acct.provider === "gmail" ? GMAIL.drafts : "Drafts");
  }

  saveDraft(input: DraftInput): Promise<DraftResult> {
    return this.run(async c => {
      const folder = await this.draftsPath(c);
      const { raw, messageId } = buildDraft({ name: this.acct.name, address: this.acct.address }, input);
      this.drafts = folder;
      try {
        const r = await c.append(folder, raw, ["\\Draft", "\\Seen"], new Date());
        return { folder, messageId, ...(r && r.uid ? { uid: Number(r.uid) } : {}) };
      } finally {
        this.drafts = null;
      }
    });
  }
}

/** How far back a Sent folder is read the first time (the hub's reply tracking looks 14 days back). */
export const SENT_BACKFILL_DAYS = 14;
export const SENT_BACKFILL_MAX = 150;

/** Everything for one IMAP account: a watcher per configured mailbox, plus one for the Sent
    folder once it is found (read-only, like the rest). */
export class ImapAccountRunner {
  readonly watchers: MailboxWatcher[];
  readonly session: ImapSession;
  /** The Sent folder being watched, once found. */
  sent: string | null = null;
  private stopped = false;

  constructor(
    readonly acct: ImapAccount,
    private opts: ImapOptions,
    private deliver: (m: NewMessage) => Promise<void>,
    private onState: (s: AccountState) => void,
    /** Called when a watcher is added after start (the Sent one), so it gets the hub's cursor. */
    private onWatcher?: (w: MailboxWatcher) => void,
  ) {
    this.watchers = acct.mailboxes.map(mb => new MailboxWatcher(acct, mb, opts, deliver, onState));
    this.session = new ImapSession(acct, opts);
  }

  start() {
    this.stopped = false;
    for (const w of this.watchers) w.start();
    void this.watchSent();
  }

  async stop() {
    this.stopped = true;
    this.session.close();
    await Promise.all(this.watchers.map(w => w.stop()));
  }

  /** Is this a mailbox of this account the hub may ask about (fetch, flags)? */
  watches(mailbox: string): boolean {
    return this.watchers.some(w => w.mailbox === mailbox);
  }

  private async watchSent(): Promise<void> {
    let wait = this.opts.backoffMinMs ?? 5_000;
    while (!this.stopped) {
      try {
        const path = await this.session.sentPath();
        if (this.stopped || !path || this.watches(path)) return;
        const w = new MailboxWatcher(this.acct, path, { ...this.opts, backfillDays: SENT_BACKFILL_DAYS, backfillMax: SENT_BACKFILL_MAX }, this.deliver, this.onState, "sent");
        this.watchers.push(w);
        this.sent = path;
        w.start();
        this.onWatcher?.(w);
        this.opts.log(`${this.acct.id}: watching ${path} (sent mail, read-only)`);
        return;
      } catch (e) {
        this.opts.log(`${this.acct.id}: can't find the Sent folder yet (${(e as Error).message}); retry in ${Math.round(wait / 1000)} s`);
        await new Promise(r => { const t = setTimeout(r, wait); (t as { unref?: () => void }).unref?.(); });
        wait = Math.min(wait * 2, this.opts.backoffMaxMs ?? 5 * 60_000);
      }
    }
  }
  /** Worst state across this account's mailboxes. */
  state(): AccountState {
    const order = ["error", "backoff", "connecting", "stopped", "watching"];
    return this.watchers.map(w => w.state).sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state))[0]!;
  }
}

/** For the account check (check.ts): log in, find the folders, log out. Reads nothing, changes nothing. */
export async function checkImapLogin(acct: ImapAccount, opts: Partial<ImapOptions> = {}): Promise<string> {
  const c = makeClient(acct, { log: () => {}, ...opts }, neverDrafts, { disableAutoIdle: true });
  await c.connect();
  try {
    const boxes = await c.list();
    const drafts = acct.drafts ?? boxes.find(b => b.specialUse === "\\Drafts")?.path ?? (acct.provider === "gmail" && boxes.some(b => b.path === GMAIL.drafts) ? GMAIL.drafts : null);
    const sent = acct.sent === "none" ? null : acct.sent ?? boxes.find(b => b.specialUse === "\\Sent")?.path ?? null;
    const watched: string[] = [];
    for (const m of acct.mailboxes) {
      if (!boxes.some(b => b.path === m)) throw new Error(`no folder called "${m}"`);
      const s = await c.status(m, { messages: true });
      watched.push(`${m} (${(s && s.messages) ?? "?"} messages)`);
    }
    if (acct.drafts && !boxes.some(b => b.path === acct.drafts)) throw new Error(`no folder called "${acct.drafts}"`);
    if (acct.sent && acct.sent !== "none" && !boxes.some(b => b.path === acct.sent)) throw new Error(`no folder called "${acct.sent}"`);
    return `login works; watching ${watched.join(", ")}${sent ? ` and ${sent} (sent mail)` : ""}; drafts go to ${drafts ?? "Drafts (no \\Drafts folder found; it will be used if it exists)"}`;
  } finally {
    await c.logout().catch(() => c.close());
  }
}
