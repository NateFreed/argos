// The mail service's side of the socket. Four things can be asked of it, and nothing else:
// subscribe (be told about new mail), fetch (one message's source), flags (which messages are
// read, looked up read-only), draft (save to Drafts).

import { chmodSync, existsSync, lstatSync, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import {
  ACCOUNT_ID, encodeLine, LineReader, MAX_FLAGS_UIDS,
  type AccountState, type Cursor, type HubRequest, type NewMessage, type ServiceEvent,
} from "../protocol";
import { publicInfo, type Account, type ImapAccount } from "./creds";
import { checkDraft, DraftError } from "./draft";
import { ImapAccountRunner, type ImapOptions, type MailboxWatcher } from "./imap";

/** Requests from the hub are small: a draft is the biggest (200 KB of text). */
const MAX_REQUEST_LINE = 1024 * 1024;
const MAX_DRAFTS_PER_HOUR = 60;
const MAX_CONCURRENT_PER_CONN = 4;

export type ServiceDeps = {
  log: (m: string) => void;
  version: string;
  imap?: Partial<ImapOptions>;
};

type Runner = { kind: "imap"; acct: ImapAccount; imap: ImapAccountRunner };

class Conn {
  busy = 0;
  constructor(readonly sock: Socket) {}
  send(e: ServiceEvent): Promise<void> {
    if (this.sock.destroyed) return Promise.reject(new Error("hub_gone"));
    const ok = this.sock.write(encodeLine(e));
    return ok ? Promise.resolve() : new Promise((res, rej) => {
      const done = () => { this.sock.off("close", gone); res(); };
      const gone = () => { this.sock.off("drain", done); rej(new Error("hub_gone")); };
      this.sock.once("drain", done);
      this.sock.once("close", gone);
    });
  }
}

/** The hub's position in one mailbox: null when it has none yet (first sync). */
function cursorOf(cursors: Cursor[], account: string, mailbox: string): { uidvalidity: number; uid: number } | null {
  const c = cursors.find(x => x.account === account && x.mailbox === mailbox);
  return c ? { uidvalidity: c.uidvalidity, uid: c.uid } : null;
}

export class MailService {
  private runners = new Map<string, Runner>();
  private subscriber: Conn | null = null;
  private server: Server | null = null;
  private draftTimes = new Map<string, number[]>();
  private statusTimer: ReturnType<typeof setTimeout> | null = null;
  /** The current subscriber's cursors, for a watcher that comes up after it subscribed (Sent). */
  private cursors: Cursor[] | undefined;

  constructor(private accounts: Account[], private deps: ServiceDeps) {
    const imapOpts: ImapOptions = { log: deps.log, ...deps.imap };
    const deliver = (m: NewMessage) => this.deliver(m);
    const onState = () => this.statusChanged();
    for (const a of accounts) {
      // The Sent watcher comes up after the hub may have subscribed: give it the hub's cursor then.
      const onWatcher = (w: MailboxWatcher) => { if (this.cursors) w.setCursor(cursorOf(this.cursors, a.id, w.mailbox)); };
      this.runners.set(a.id, { kind: "imap", acct: a, imap: new ImapAccountRunner(a, imapOpts, deliver, onState, onWatcher) });
    }
  }

  async start(): Promise<void> {
    for (const r of this.runners.values()) r.imap.start();
  }

  async stop(): Promise<void> {
    this.server?.close();
    for (const r of this.runners.values()) await r.imap.stop();
  }

  states(): AccountState[] {
    return [...this.runners.values()].map(r => r.imap.state());
  }

  private statusChanged() {
    if (this.statusTimer || !this.subscriber) return;
    this.statusTimer = setTimeout(() => {
      this.statusTimer = null;
      this.subscriber?.send({ type: "status", accounts: this.states() }).catch(() => {});
    }, 200);
  }

  private async deliver(m: NewMessage): Promise<void> {
    const sub = this.subscriber;
    if (!sub) throw new Error("no_subscriber");
    await sub.send(m);
  }

  private setCursors(cursors: Cursor[] | undefined) {
    this.cursors = cursors;
    const find = (account: string, mailbox: string) => (cursors ? cursorOf(cursors, account, mailbox) : undefined);
    for (const r of this.runners.values()) for (const w of r.imap.watchers) w.setCursor(find(r.acct.id, w.mailbox));
  }

  /** Listens on a Unix socket. `mode` 0600 (the default): only this user may connect; 0660 for the
      advanced setup, where the hub's user is in the socket's group (docs/mail.md). */
  listen(path: string, mode = 0o600): Promise<void> {
    // A stale socket from a previous run is replaced; anything else at that path is left alone.
    if (existsSync(path)) {
      if (!lstatSync(path).isSocket()) return Promise.reject(new Error(`${path} exists and is not a socket`));
      unlinkSync(path);
    }
    this.server = createServer(sock => this.accept(sock));
    return new Promise((res, rej) => {
      this.server!.once("error", rej);
      this.server!.listen(path, () => {
        try { chmodSync(path, mode); } catch {}
        res();
      });
    });
  }

  /** Public for tests: serve one connection (a socket pair or a real Unix socket). */
  accept(sock: Socket): void {
    const conn = new Conn(sock);
    const reader = new LineReader(
      m => void this.handle(conn, m),
      MAX_REQUEST_LINE,
      e => { this.deps.log(`hub connection: ${e.message}`); sock.destroy(); },
    );
    sock.on("data", d => reader.push(d));
    sock.on("error", () => {});
    sock.on("close", () => {
      if (this.subscriber === conn) {
        this.subscriber = null;
        this.setCursors(undefined);
      }
    });
    void conn.send({ type: "hello", version: this.deps.version, accounts: this.accounts.map(publicInfo) }).catch(() => {});
  }

  private async handle(conn: Conn, msg: unknown): Promise<void> {
    const req = msg as HubRequest;
    const id = typeof req?.id === "number" && Number.isInteger(req.id) ? req.id : -1;
    const reply = (ok: boolean, v: unknown) =>
      conn.send(ok ? { type: "reply", id, ok: true, result: v } : { type: "reply", id, ok: false, error: String(v) }).catch(() => {});
    if (id < 0) return void reply(false, "bad_request");
    if (conn.busy >= MAX_CONCURRENT_PER_CONN) return void reply(false, "busy");
    conn.busy++;
    try {
      await reply(true, await this.run(conn, req));
    } catch (e) {
      const m = e instanceof DraftError ? e.message : (e as Error).message || "failed";
      await reply(false, m.slice(0, 200));
    } finally {
      conn.busy--;
    }
  }

  private runner(account: unknown): Runner {
    if (typeof account !== "string" || !ACCOUNT_ID.test(account)) throw new Error("bad_account");
    const r = this.runners.get(account);
    if (!r) throw new Error("unknown_account");
    return r;
  }

  private async run(conn: Conn, req: HubRequest): Promise<unknown> {
    switch (req.op) {
      case "subscribe": {
        if (!Array.isArray(req.cursors) || req.cursors.length > 100) throw new Error("bad_cursors");
        const cursors: Cursor[] = [];
        for (const c of req.cursors) {
          if (!c || typeof c.account !== "string" || typeof c.mailbox !== "string" || !Number.isSafeInteger(c.uidvalidity) || !Number.isSafeInteger(c.uid) || c.uid < 0) throw new Error("bad_cursors");
          cursors.push({ account: c.account, mailbox: c.mailbox, uidvalidity: c.uidvalidity, uid: c.uid });
        }
        const old = this.subscriber;
        this.subscriber = conn;
        if (old && old !== conn) old.sock.end();
        this.setCursors(cursors);
        return { accounts: this.states() };
      }
      case "status":
        return { accounts: this.states() };
      case "fetch": {
        const r = this.runner(req.account);
        if (!Number.isSafeInteger(req.uid) || req.uid <= 0 || !Number.isSafeInteger(req.uidvalidity) || req.uidvalidity < 0) throw new Error("bad_uid");
        if (typeof req.mailbox !== "string" || !r.imap.watches(req.mailbox)) throw new Error("unknown_mailbox");
        const raw = await r.imap.session.fetchSource(req.mailbox, req.uidvalidity, req.uid);
        return { raw: raw.toString("base64") };
      }
      case "flags": {
        const r = this.runner(req.account);
        if (typeof req.mailbox !== "string" || !r.imap.watches(req.mailbox)) throw new Error("unknown_mailbox");
        if (!Number.isSafeInteger(req.uidvalidity) || req.uidvalidity < 0) throw new Error("bad_uid");
        if (!Array.isArray(req.uids) || req.uids.length > MAX_FLAGS_UIDS || !req.uids.every(u => Number.isSafeInteger(u) && u > 0)) throw new Error("bad_uids");
        const uids = [...new Set(req.uids as number[])].sort((a, b) => a - b);
        return await r.imap.session.flags(req.mailbox, req.uidvalidity, uids);
      }
      case "draft": {
        const r = this.runner(req.account);
        const draft = checkDraft(req.draft);
        const now = Date.now();
        const times = (this.draftTimes.get(r.acct.id) ?? []).filter(t => now - t < 3_600_000);
        if (times.length >= MAX_DRAFTS_PER_HOUR) throw new Error("too_many_drafts");
        times.push(now);
        this.draftTimes.set(r.acct.id, times);
        const result = await r.imap.session.saveDraft(draft);
        this.deps.log(`${r.acct.id}: saved a draft to ${result.folder}`);
        return result;
      }
      default:
        throw new Error("unknown_op");
    }
  }
}
