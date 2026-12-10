// The channel between the mail watcher (argos-mail: holds the credentials, talks IMAP) and the hub.
// A Unix socket, mode 0600 in a 0700 directory by default (see socketPath below), so only the
// owner's user can connect; in the advanced setup (docs/mail.md) it is 0660 for one shared group.
// One JSON object per line.
//
// The service can only: report new messages, hand back a message's source, say which messages
// have been read (IMAP \Seen, looked up without changing anything), save a draft.
// No secret ever crosses this channel: accounts are described by id, label and address only.

export type AccountKind = "imap";

export type AccountInfo = {
  id: string;
  kind: AccountKind;
  label: string;
  /** The account's own address (the From line of its drafts). */
  address: string;
};

export type AccountState = {
  id: string;
  state: "connecting" | "watching" | "backoff" | "stopped" | "error";
  since: number;
  lastError?: string;
  /** When the next reconnect attempt is due (state "backoff"). */
  retryAt?: number;
  lastMessageAt?: number;
};

/** Where the hub has got to in one mailbox: UIDVALIDITY + the highest UID stored. */
export type Cursor = { account: string; mailbox: string; uidvalidity: number; uid: number };

export type NewMessage = {
  type: "message";
  account: string;
  mailbox: string;
  uidvalidity: number;
  uid: number;
  /** IMAP INTERNALDATE, ms since epoch. */
  receivedAt: number;
  size: number;
  /** Delivered as part of the first sync of a mailbox (older mail, so: no notifications). */
  backfill: boolean;
  /** "sent" when it comes from the account's Sent folder (the owner wrote it). Absent: an inbox. */
  role?: "sent";
  /** Whether the message was already read (\Seen) when it was fetched. */
  seen?: boolean;
  /** The message source, base64. Only the header when `truncated`. */
  raw?: string;
  truncated?: boolean;
};

export type DraftInput = {
  to: { name?: string; address: string }[];
  cc?: { name?: string; address: string }[];
  subject: string;
  text: string;
  inReplyTo?: string;
  references?: string[];
};

export type HubRequest =
  | { id: number; op: "subscribe"; cursors: Cursor[] }
  | { id: number; op: "fetch"; account: string; mailbox: string; uidvalidity: number; uid: number }
  | { id: number; op: "flags"; account: string; mailbox: string; uidvalidity: number; uids: number[] }
  | { id: number; op: "draft"; account: string; draft: DraftInput }
  | { id: number; op: "status" };

export type ServiceEvent =
  | { type: "hello"; version: string; accounts: AccountInfo[] }
  | { type: "status"; accounts: AccountState[] }
  | NewMessage
  | { type: "reply"; id: number; ok: true; result: unknown }
  | { type: "reply"; id: number; ok: false; error: string };

/** What `fetch` returns: the source (base64). */
export type FetchResult = { raw?: string };
export type DraftResult = { folder: string; uid?: number; messageId: string };
/** What `flags` returns: of the UIDs asked about, those marked read, and those no longer in the
    mailbox (deleted, or archived out of a Gmail inbox). The rest are there and unread. */
export type FlagsResult = { seen: number[]; missing: number[] };
/** The most UIDs one `flags` request may ask about. */
export const MAX_FLAGS_UIDS = 500;

/** Splits a byte stream into lines and parses each as JSON. Refuses lines over `maxLine`
    bytes (the service side keeps this small, so the hub can't make it buffer much). */
export class LineReader {
  private buf = "";
  private dec = new TextDecoder();
  constructor(private onMessage: (m: unknown) => void, private maxLine: number, private onError: (e: Error) => void) {}

  push(chunk: Uint8Array | string): void {
    this.buf += typeof chunk === "string" ? chunk : this.dec.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      if (!line.trim()) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { this.onError(new Error("bad_json_line")); continue; }
      this.onMessage(parsed);
    }
    if (this.buf.length > this.maxLine) {
      this.buf = "";
      this.onError(new Error("line_too_long"));
    }
  }
}

export const encodeLine = (m: unknown): string => JSON.stringify(m) + "\n";

export const ACCOUNT_ID = /^[a-z0-9][a-z0-9-]{0,30}$/;

/** Where the hub's own watcher listens: $XDG_RUNTIME_DIR/argos/mail.sock (a per-user tmpfs), or
    <dataDir>/mail.sock when there is no runtime directory. HUB_MAIL_SOCKET overrides it (and then
    the hub only connects: something else runs the watcher). */
export function defaultSocketPath(env: Record<string, string | undefined>, dataDir: string): string {
  return env.XDG_RUNTIME_DIR ? `${env.XDG_RUNTIME_DIR.replace(/\/+$/, "")}/argos/mail.sock` : `${dataDir.replace(/\/+$/, "")}/mail.sock`;
}
