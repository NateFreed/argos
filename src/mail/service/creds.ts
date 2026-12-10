// Reads the mail accounts from a JSON file, by default ~/.config/argos/mail/accounts.json
// (HUB_MAIL_ACCOUNTS overrides it). The file holds passwords, so it must belong to the user
// reading it and be readable by nobody else (mode 0600): the watcher refuses to start otherwise.
// `bun scripts/mail-add-account.ts` writes it for you.
//
// Two kinds of account ("provider"):
//   [{ "id": "personal", "provider": "gmail", "user": "me@example.com", "password": "app password" },
//    { "id": "work", "provider": "imap", "host": "imap.example.com", "port": 993,
//      "user": "me@example.com", "password": "app-password", "address": "me@example.com" }]
//
// Gmail: imap.gmail.com:993 with an app password (spaces in it are dropped); drafts go to the
// folder flagged \Drafts, i.e. [Gmail]/Drafts. Generic IMAP: host and port (default 993, TLS).
// Optional per account: "label" (shown in the app), "name" (the From name on drafts),
// "address" (default: the login), "mailboxes" (default ["INBOX"]), "drafts" and "sent" (folder
// names; found by their special-use flag when not set; "sent": "none" watches no Sent folder).

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { ACCOUNT_ID, type AccountInfo } from "../protocol";

export const PROVIDERS = ["gmail", "imap"] as const;
export type Provider = (typeof PROVIDERS)[number];

/** Gmail's IMAP server, and where it keeps drafts when no folder carries the \Drafts flag. */
export const GMAIL = { host: "imap.gmail.com", port: 993, drafts: "[Gmail]/Drafts" } as const;

export type ImapAccount = {
  kind: "imap";
  /** "gmail" or generic "imap" (the default). */
  provider?: Provider;
  id: string;
  label: string;
  host: string;
  port: number;
  user: string;
  pass: string;
  /** The account's own address: the From line of its drafts (default: the login). */
  address: string;
  /** Display name for the From line of drafts. */
  name?: string;
  /** Drafts folder; found by its \Drafts special-use flag when not set. */
  drafts?: string;
  /** Sent folder, watched read-only so the hub sees the owner's replies; found by its \Sent
      special-use flag when not set. "none": don't watch one. */
  sent?: string;
  mailboxes: string[];
  /** Tests only: plain TCP to a fake server on loopback. Never read from the accounts file. */
  insecure?: boolean;
};

export type Account = ImapAccount;

export class AccountsFileError extends Error {}

/** ~/.config/argos/mail/accounts.json, or HUB_MAIL_ACCOUNTS. */
export function accountsFilePath(env: Record<string, string | undefined> = process.env): string {
  if (env.HUB_MAIL_ACCOUNTS) return env.HUB_MAIL_ACCOUNTS;
  const home = env.HOME || homedir();
  return join(env.XDG_CONFIG_HOME || join(home, ".config"), "argos", "mail", "accounts.json");
}

/** Throws unless the file exists, is a regular file owned by this user, and is not readable or
    writable by group or others. The message never includes anything from inside the file. */
export function checkAccountsFile(path: string): void {
  let st;
  try {
    st = statSync(path);
  } catch {
    throw new AccountsFileError(`no accounts file at ${path} (add one with: bun scripts/mail-add-account.ts; see docs/mail.md)`);
  }
  if (!st.isFile()) throw new AccountsFileError(`${path} is not a file`);
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) throw new AccountsFileError(`${path} belongs to another user; it must belong to the user running the mail watcher`);
  const mode = st.mode & 0o777;
  if (mode & 0o077) throw new AccountsFileError(`${path} is readable by others (mode ${mode.toString(8)}); run: chmod 600 ${path}`);
}

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** One account from the file. Errors name the field, never its value. */
export function parseAccount(x: unknown, index: number): Account {
  if (!x || typeof x !== "object" || Array.isArray(x)) throw new Error(`account #${index + 1} is not an object`);
  const o = x as Record<string, unknown>;
  const id = str(o.id) ?? "";
  if (!ACCOUNT_ID.test(id)) throw new Error(`account #${index + 1}: "id" must be lowercase letters, digits and dashes (at most 31)`);
  const need = (k: string) => {
    const v = str(o[k]);
    if (!v) throw new Error(`${id}: missing ${k}`);
    return v;
  };
  const provider = (o.provider === undefined ? "imap" : o.provider) as Provider;
  if (!PROVIDERS.includes(provider)) throw new Error(`${id}: provider must be "gmail" or "imap"`);
  const gmail = provider === "gmail";
  // A password is taken as is (spaces included), but must be a non-empty string. Gmail shows app
  // passwords in groups of four; the spaces aren't part of it.
  if (typeof o.password !== "string" || !o.password) throw new Error(`${id}: missing password`);
  if (/[\r\n\0]/.test(o.password)) throw new Error(`${id}: password has a line break`);
  const pass = gmail ? o.password.replace(/\s+/g, "") : o.password;
  if (!pass) throw new Error(`${id}: missing password`);
  const port = gmail ? GMAIL.port : o.port === undefined ? 993 : Number(o.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${id}: bad port`);
  let mailboxes = ["INBOX"];
  if (o.mailboxes !== undefined) {
    if (!Array.isArray(o.mailboxes) || !o.mailboxes.length || !o.mailboxes.every(m => typeof m === "string" && m.trim())) throw new Error(`${id}: mailboxes must be a list of folder names`);
    mailboxes = (o.mailboxes as string[]).map(m => m.trim());
  }
  const user = need("user");
  const address = str(o.address) ?? user;
  if (!/^[^\s@]+@[^\s@]+$/.test(address)) throw new Error(`${id}: address must be an email address`);
  return {
    kind: "imap",
    provider,
    id,
    label: str(o.label) ?? id,
    host: gmail ? GMAIL.host : need("host"),
    port,
    user,
    pass,
    address,
    ...(str(o.name) ? { name: str(o.name) } : {}),
    ...(str(o.drafts) ? { drafts: str(o.drafts) } : {}),
    ...(str(o.sent) ? { sent: str(o.sent) } : {}),
    mailboxes,
  };
}

/** Every account in the file. A file that's missing, unreadable, too open or not a JSON list
    throws (the watcher won't start); one bad account is reported and skipped, so one typo
    doesn't stop the others. A repeated id keeps the first. */
export function loadAccounts(path: string, log: (m: string) => void): Account[] {
  checkAccountsFile(path);
  let list: unknown;
  try {
    list = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // Not the parser's message: it can quote the file, and the file holds passwords.
    throw new AccountsFileError(`${path} is not valid JSON`);
  }
  if (!Array.isArray(list)) throw new AccountsFileError(`${path} must hold a JSON list of accounts`);
  const out: Account[] = [];
  list.forEach((x, i) => {
    try {
      const a = parseAccount(x, i);
      if (out.some(b => b.id === a.id)) throw new Error(`${a.id}: id used twice`);
      out.push(a);
    } catch (e) {
      log(`skipping an account (${(e as Error).message})`);
    }
  });
  return out;
}

/** What the hub may know about an account: never the login secret. */
export function publicInfo(a: Account): AccountInfo {
  return { id: a.id, kind: a.kind, label: a.label, address: a.address };
}

// ---- writing the file (scripts/mail-add-account.ts) ----

/** The file's entries as written (no checks beyond "a JSON list"), or [] when there's no file. */
export function readAccountsRaw(path: string): Record<string, unknown>[] {
  if (!existsSync(path)) return [];
  let list: unknown;
  try { list = JSON.parse(readFileSync(path, "utf8")); } catch { throw new AccountsFileError(`${path} is not valid JSON`); }
  if (!Array.isArray(list)) throw new AccountsFileError(`${path} must hold a JSON list of accounts`);
  return list as Record<string, unknown>[];
}

/** Writes the list: the directory 0700, the file 0600, replaced in one step (never half-written,
    never readable by others, even for a moment). */
export function writeAccountsFile(path: string, list: unknown[]): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(list, null, 2) + "\n", { mode: 0o600, flag: "w" });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

/** Adds the entry, or replaces the one with the same id. Returns whether it replaced one. */
export function upsertAccount(path: string, entry: Record<string, unknown>): boolean {
  parseAccount(entry, 0); // refuse to write something the watcher would skip
  const list = readAccountsRaw(path);
  const i = list.findIndex(x => x && x.id === entry.id);
  if (i >= 0) list[i] = entry; else list.push(entry);
  writeAccountsFile(path, list);
  return i >= 0;
}

/** Removes the account with this id. Returns whether there was one. */
export function removeAccount(path: string, id: string): boolean {
  const list = readAccountsRaw(path);
  const rest = list.filter(x => !(x && x.id === id));
  if (rest.length === list.length) return false;
  writeAccountsFile(path, rest);
  return true;
}

/** Which provider and IMAP server an address probably uses: Gmail for gmail.com and
    googlemail.com (a Google Workspace domain is Gmail too, but can't be told from the address),
    else imap.<domain>. */
export function guessServer(address: string): { provider: Provider; host: string } {
  const domain = address.slice(address.lastIndexOf("@") + 1).trim().toLowerCase();
  if (domain === "gmail.com" || domain === "googlemail.com") return { provider: "gmail", host: GMAIL.host };
  return { provider: "imap", host: domain ? `imap.${domain}` : "" };
}
