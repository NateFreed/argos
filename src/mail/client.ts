// The hub's side of the mail socket: subscribes with where it got to, takes new messages in
// order, and asks the service for message sources and draft saves. Reconnects on its own.

import { createConnection, type Socket } from "node:net";
import {
  encodeLine, LineReader,
  type AccountInfo, type AccountState, type Cursor, type DraftInput, type DraftResult, type FetchResult, type FlagsResult, type NewMessage, type ServiceEvent,
} from "./protocol";

/** A 40 MB message is ~54 MB of base64 on one line. */
const MAX_EVENT_LINE = 64 * 1024 * 1024;

export type ClientOptions = {
  log: (m: string) => void;
  onMessage: (m: NewMessage) => Promise<void>;
  onHello?: (accounts: AccountInfo[], version: string) => void;
  onStatus?: (s: AccountState[]) => void;
  cursors: () => Cursor[];
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
  /** Tests: connect to something other than a Unix socket path. */
  connect?: () => Socket;
};

export class MailServiceError extends Error {}

export class MailClient {
  connected = false;
  subscribed = false;
  version: string | null = null;
  accounts: AccountInfo[] = [];
  states: AccountState[] = [];
  private sock: Socket | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private chain: Promise<void> = Promise.resolve();
  private stopped = false;
  private failures = 0;
  private lastErrorCode: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private path: string, private opts: ClientOptions) {}

  start(): void {
    this.stopped = false;
    this.open();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.sock?.destroy();
  }

  /** Waits until queued messages are stored (tests). */
  idle(): Promise<void> {
    return this.chain;
  }

  private open() {
    if (this.stopped) return;
    const sock = this.opts.connect ? this.opts.connect() : createConnection({ path: this.path });
    this.sock = sock;
    const reader = new LineReader(m => this.onEvent(m as ServiceEvent), MAX_EVENT_LINE, e => {
      this.opts.log(`mail service: ${e.message}`);
      sock.destroy();
    });
    sock.on("connect", () => {
      this.connected = true;
      this.failures = 0;
      this.lastErrorCode = null;
    });
    sock.on("data", d => reader.push(d));
    sock.on("error", (e: NodeJS.ErrnoException) => {
      const code = e.code || e.message;
      if (code !== this.lastErrorCode) {
        this.lastErrorCode = code;
        const hint = code === "ENOENT" || code === "ECONNREFUSED" ? " (is the mail watcher running?)"
          : code === "EACCES" ? " (the hub's user may not open this socket; see docs/mail.md)" : "";
        this.opts.log(`mail service: can't connect to ${this.path}: ${code}${hint}`);
      }
    });
    sock.on("close", () => {
      if (this.sock !== sock) return;
      const was = this.subscribed;
      this.connected = false;
      this.subscribed = false;
      this.sock = null;
      for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new MailServiceError("mail_service_unavailable")); }
      this.pending.clear();
      if (was) this.opts.log("mail service: disconnected");
      if (this.stopped) return;
      const min = this.opts.reconnectMinMs ?? 1_000, max = this.opts.reconnectMaxMs ?? 30_000;
      const delay = Math.min(max, min * 2 ** Math.min(this.failures++, 10));
      this.timer = setTimeout(() => this.open(), delay);
    });
  }

  private onEvent(e: ServiceEvent) {
    switch (e?.type) {
      case "hello":
        this.version = String(e.version);
        this.accounts = Array.isArray(e.accounts) ? e.accounts : [];
        this.opts.onHello?.(this.accounts, this.version);
        this.request("subscribe", { cursors: this.opts.cursors() }, 30_000)
          .then(r => {
            this.subscribed = true;
            const states = (r as { accounts?: AccountState[] }).accounts;
            if (states) { this.states = states; this.opts.onStatus?.(states); }
            this.opts.log(`mail service ${this.version}: subscribed, ${this.accounts.length} account(s)`);
          })
          .catch(err => this.opts.log(`mail service: subscribe failed: ${err.message}`));
        return;
      case "status":
        this.states = e.accounts;
        this.opts.onStatus?.(e.accounts);
        return;
      case "message":
        // One at a time, in order, so the stored cursor only ever moves forward.
        this.chain = this.chain.then(() => this.opts.onMessage(e)).catch(err => this.opts.log(`mail: storing ${e.account}/${e.mailbox} #${e.uid} failed: ${err.message}`));
        return;
      case "reply": {
        const p = this.pending.get(e.id);
        if (!p) return;
        this.pending.delete(e.id);
        clearTimeout(p.timer);
        if (e.ok) p.resolve(e.result);
        else p.reject(new MailServiceError(e.error));
        return;
      }
    }
  }

  private request(op: string, payload: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const sock = this.sock;
    if (!sock || !this.connected) return Promise.reject(new MailServiceError("mail_service_unavailable"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new MailServiceError("mail_service_timeout")); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      sock.write(encodeLine({ id, op, ...payload }));
    });
  }

  fetch(account: string, mailbox: string, uidvalidity: number, uid: number): Promise<FetchResult> {
    return this.request("fetch", { account, mailbox, uidvalidity, uid }, 90_000) as Promise<FetchResult>;
  }

  /** Which of these UIDs are read, and which have left the mailbox. */
  flags(account: string, mailbox: string, uidvalidity: number, uids: number[]): Promise<FlagsResult> {
    return this.request("flags", { account, mailbox, uidvalidity, uids }, 60_000) as Promise<FlagsResult>;
  }

  saveDraft(account: string, draft: DraftInput): Promise<DraftResult> {
    return this.request("draft", { account, draft }, 60_000) as Promise<DraftResult>;
  }

  status(): Promise<{ accounts: AccountState[] }> {
    return this.request("status", {}, 10_000) as Promise<{ accounts: AccountState[] }>;
  }
}
