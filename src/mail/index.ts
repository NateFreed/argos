// Mail in the hub: takes new messages from the mail watcher, stores metadata, triages each one
// with a local model (if one is configured), notifies for priority mail, and serves the mail API.
// Mail is read-only by design: the watcher opens mailboxes with EXAMINE, fetches with BODY.PEEK,
// and its IMAP command firewall lets through nothing that changes mail except APPEND to Drafts.
// There is no code to send mail.
//
// Architecture (HUB_MAIL=on; the default HUB_MAIL=off runs no watcher, opens no socket and the
// mail screens say mail is off):
//   - The watcher is a separate process, `bun src/mail/service/main.ts` (argos-mail). The hub
//     starts it as a child, as the same user, and restarts it if it exits (watcher.ts). It reads
//     the accounts (passwords included) from ~/.config/argos/mail/accounts.json, which must be
//     mode 0600 and owned by that user; otherwise nothing starts and the app shows why.
//   - Hub and watcher talk over a Unix socket, one JSON object per line (protocol.ts), at
//     $XDG_RUNTIME_DIR/argos/mail.sock (or <data dir>/mail.sock), mode 0600 in a 0700 directory.
//     The hub never holds the passwords; it parses mail itself, so the MIME parser never runs
//     next to them.
//   - Advanced: set HUB_MAIL_SOCKET and the hub only connects there, starting nothing. That is
//     for a watcher run as its own locked-down user by a system unit (docs/mail.md), so nothing
//     running as the owner (the hub, agents) can read the passwords.
// A child process (rather than the watcher in-process) keeps one code path for both setups and
// keeps an IMAP crash or hang from taking the hub with it.
//
//   registerMail(app, db)   wires it all up (one line in the server)
//   onMailItem(cb)          each parsed new message, for the calendar (invites, dates)

import type { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import { publish } from "../events";
import { logEngine } from "../stats";
import { initNotify, notify, notifyRoutes, type NotifyOptions } from "../notify";
import { MailClient } from "./client";
import { hostsFromEnv, Router } from "./http";
import { parseRaw, plainText, snippet, type ParsedMail } from "./parse";
import { defaultSocketPath, MAX_FLAGS_UIDS, type NewMessage } from "./protocol";
import { mailRoutes } from "./routes";
import { accountsFilePath } from "./service/creds";
import { MailStore, type ItemRow, type SeenState, type SourceRow } from "./store";
import { decide, defaultTriageConfig, priorityLine, ruleTriage, schoolDomains, triageWithModel, TriageUnavailable, type TriageConfig } from "./triage";
import { WatcherProcess, type WatcherOptions } from "./watcher";

/** What onMailItem callbacks get: the parsed message plus where it is in the hub. */
export type MailItem = ParsedMail & {
  itemId: number;
  account: string;
  mailbox: string;
  receivedAt: number;
  /** Older mail sent on a mailbox's first sync. */
  backfill: boolean;
  /** True when this is a second copy of a message already passed on (the same message in two
      of the owner's accounts) that carries calendar parts the first copy didn't. */
  update: boolean;
};

const callbacks: ((m: MailItem) => void | Promise<void>)[] = [];

/** Calls `cb` with each new message once it's stored (before triage). Returns an unsubscribe.
    Callbacks don't hold up the mail: they run alongside, and an error is logged, not thrown. */
export function onMailItem(cb: (m: MailItem) => void | Promise<void>): () => void {
  callbacks.push(cb);
  return () => { const i = callbacks.indexOf(cb); if (i >= 0) callbacks.splice(i, 1); };
}

/** The calendar's message shape (src/calendar/email.ts, EmailMessage). */
export type CalendarEmail = {
  messageId: string; from: string; subject: string; date: number; text?: string; html?: string; calendarParts?: string[];
};

export function calendarEmailOf(m: MailItem): CalendarEmail {
  const from = m.from ? (m.from.name ? `"${m.from.name.replace(/["\\]/g, "")}" <${m.from.address}>` : m.from.address) : "";
  return {
    messageId: m.messageId ?? `<item-${m.itemId}@hub>`,
    from,
    subject: m.subject,
    date: m.date ?? m.receivedAt,
    text: m.text,
    ...(m.html ? { html: m.html } : {}),
    ...(m.calendar.length ? { calendarParts: m.calendar.map(c => c.content) } : {}),
  };
}

/** What the calendar step offers the mail module. Every part is optional. */
export type CalendarHooks = {
  /** Invites and dates in a message (calendar: extractFromEmail). */
  extractFromEmail?: (m: CalendarEmail) => Promise<unknown>;
};

/** THE HOOK for the calendar, wired at merge in src/server.ts, e.g.
      import * as calendar from "./calendar/index";
      connectCalendar(calendar);
    Each new message goes to the calendar for invites and dates; a second copy of a message is
    passed on only for invites it adds.
    Returns an unsubscribe. */
export function connectCalendar(cal: CalendarHooks, log: (m: string) => void = console.log): () => void {
  return onMailItem(async m => {
    const msg = calendarEmailOf(m);
    if (cal.extractFromEmail && (!m.update || m.calendar.length)) {
      await Promise.resolve(cal.extractFromEmail(msg)).catch(e => log(`calendar: reading mail #${m.itemId} failed: ${(e as Error).message}`));
    }
  });
}

/** HUB_MAIL: "on" turns mail on; anything else (default) leaves it off. */
export function mailEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return (env.HUB_MAIL ?? "").trim().toLowerCase() === "on";
}

export type MailOptions = {
  /** Mail on or off. Default: HUB_MAIL=on. Off: the routes answer (empty), nothing else runs. */
  enabled?: boolean;
  /** Connect to a watcher someone else runs (default HUB_MAIL_SOCKET). Unset: the hub starts
      its own watcher as a child, listening at defaultSocketPath(). */
  socketPath?: string;
  /** For the default socket path when there's no $XDG_RUNTIME_DIR (default ~/.local/share/argos). */
  dataDir?: string;
  /** The accounts file the child watcher reads (default HUB_MAIL_ACCOUNTS or
      ~/.config/argos/mail/accounts.json). */
  accountsFile?: string;
  /** Overrides for the child watcher, or false to never start one (tests). */
  watcher?: Partial<WatcherOptions> | false;
  /** Besides loopback: host names the API answers to. Default: HUB_ORIGIN's host. */
  allowedHosts?: string[];
  log?: (m: string) => void;
  now?: () => number;
  notify?: NotifyOptions;
  /** Partial overrides, or false to leave messages untriaged (tests). */
  triage?: Partial<TriageConfig> | false;
  /** Don't open the socket (tests that drive ingest() directly). */
  connect?: boolean;
  /** Tests: connect somewhere other than socketPath. */
  clientConnect?: () => import("node:net").Socket;
  /** Most priority-mail notifications per hour; the rest still show in the app. */
  maxNotifyPerHour?: number;
  /** Mail domains that count as the owner's school or workplace. Default HUB_MAIL_SCHOOL_DOMAINS or HUB_SCHOOL_DOMAINS (none). */
  schoolDomains?: string[];
  /** How often to ask the mailboxes which recent messages are read (default 90 s, which keeps
      the service's second connection open between checks), or false for never (tests). */
  seenEveryMs?: number | false;
};

/** Read state is kept for mail this recent (Today shows two weeks). */
const SEEN_WINDOW = 14 * 86_400_000;

const DAY = 86_400_000;

export type MailHub = {
  store: MailStore;
  client: MailClient;
  router: Router;
  /** The child watcher, when the hub runs one. */
  watcher: WatcherProcess | null;
  ingest: (m: NewMessage) => Promise<void>;
  /** Resolves when the triage queue is empty (tests). */
  triageIdle: () => Promise<void>;
  /** Asks the mailboxes which recent messages are read now (the timer does this on its own). */
  refreshSeen: () => Promise<{ checked: number; changed: number }>;
  stop: () => void;
};

export function registerMail(app: { handle: (req: Request) => Promise<Response> }, db: Database, opts: MailOptions = {}): MailHub {
  const log = opts.log ?? console.log;
  const now = opts.now ?? Date.now;
  const store = new MailStore(db, now);
  initNotify(db, { now, log, ...opts.notify });
  const enabled = opts.enabled ?? mailEnabled();
  const connect = enabled && opts.connect !== false;
  const merged: TriageConfig | null = opts.triage === false ? null : { ...defaultTriageConfig(), now, ...opts.triage };
  // No model configured: mail is still stored and listed, just not sorted (it stays "pending",
  // and is triaged after a restart with a model).
  const triageCfg = enabled && merged?.url ? merged : null;
  if (enabled && merged && !merged.url) log("mail: no model configured (HUB_TRIAGE_URL or HUB_LLM_URL); mail won't be sorted");
  const maxPerHour = opts.maxNotifyPerHour ?? 10;
  const domains = opts.schoolDomains ?? schoolDomains();

  // ---- triage queue: one message at a time, oldest first ----
  const queue: { id: number; parsed: ParsedMail | null }[] = [];
  const queued = new Set<number>();
  let working: Promise<void> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let unavailableSince = 0;
  let stopped = false;

  const enqueue = (id: number, parsed: ParsedMail | null) => {
    if (!triageCfg || queued.has(id)) return;
    queued.add(id);
    queue.push({ id, parsed });
    kick();
  };

  const kick = () => {
    if (working || retryTimer || stopped) return;
    working = drain().finally(() => { working = null; });
  };

  async function textFor(item: ItemRow): Promise<ParsedMail | null> {
    // After a restart the body isn't in memory: fetch it again (it is never stored here).
    for (const s of store.sources(item.id)) {
      try {
        const r = await client.fetch(s.account, s.mailbox, s.uidvalidity, s.uid);
        if (r.raw) return (await parseRaw(new Uint8Array(Buffer.from(r.raw, "base64")))).parsed;
      } catch { /* try the next copy */ }
    }
    return null;
  }

  async function drain(): Promise<void> {
    while (queue.length && !stopped) {
      const next = queue[0]!;
      const item = store.item(next.id);
      if (!item || item.triage_status !== "pending") { queue.shift(); queued.delete(next.id); continue; }
      const parsed = next.parsed ?? (await textFor(item)) ?? stub(item);
      try {
        const t = await triageWithModel(parsed, triageCfg!, item.triage_attempts);
        store.saveTriage(item.id, decide(t, parsed, { domains }), "local", "done");
        if (store.autoDone(item.id)) log(`mail #${item.id}: a security notice already opened in Mail; marked done`);
        logEngine("secretary", "nuc", "mail triage");
        publish("mail", item.id);
        if (unavailableSince) { log(`triage: model back after ${Math.round((now() - unavailableSince) / 1000)} s`); unavailableSince = 0; }
      } catch (e) {
        if (e instanceof TriageUnavailable) {
          // The model is down (or busy with an image job): keep the queue, try again later.
          if (!unavailableSince) { unavailableSince = now(); log(`triage: ${e.message}; will retry`); }
          retryTimer = setTimeout(() => { retryTimer = null; kick(); }, Math.min(10 * 60_000, 30_000 * 2 ** Math.min(6, Math.floor((now() - unavailableSince) / 60_000))));
          return;
        }
        const attempts = store.triageFailed(item.id, (e as Error).message);
        if (attempts < 3) continue; // ask again (a little less deterministic next time)
        log(`triage #${item.id}: ${(e as Error).message} three times; using rules`);
        store.saveTriage(item.id, decide(ruleTriage(parsed), parsed, { domains, fallback: true }), "rules", "fallback", (e as Error).message);
        store.autoDone(item.id);
        logEngine("secretary", "nuc", "mail triage (rules)");
        publish("mail", item.id);
      }
      queue.shift();
      queued.delete(item.id);
      await afterTriage(item.id);
    }
  }

  function unreadable(): ParsedMail {
    return {
      messageId: null, inReplyTo: null, references: [], subject: "(a message the hub couldn't read)", from: null, replyTo: [], to: [], cc: [],
      date: null, headers: [], text: "", html: null, calendar: [], attachments: [], bulk: false, authFailed: false, automated: false,
    };
  }

  /** What the triage queue keeps in memory while it waits: just enough text. */
  function forTriage(p: ParsedMail): ParsedMail {
    const text = plainText(p).slice(0, 20_000);
    return { ...p, headers: [], text, html: null, calendar: p.calendar.map(c => ({ ...c, content: "" })) };
  }

  function stub(item: ItemRow): ParsedMail {
    return {
      messageId: item.message_id, inReplyTo: item.in_reply_to, references: [], subject: item.subject,
      from: { name: item.from_name, address: item.from_addr }, replyTo: [], to: JSON.parse(item.to_json), cc: [], date: item.sent_at,
      headers: [], text: item.snippet, html: null, calendar: [], attachments: JSON.parse(item.attachments_json), bulk: !!item.bulk, authFailed: !!item.auth_failed,
      automated: !!item.automated,
    };
  }

  async function afterTriage(id: number) {
    const item = store.item(id);
    if (!item || item.priority !== "high" || item.notified_at || item.backfill) return;
    // Already read in a mail app (or done): the owner has seen it, so no ping. It still shows in the app.
    if (item.seen === 1 || item.seen === 2 || item.done_at) return;
    if (now() - item.received_at > DAY) return; // old news by now (the box was off)
    if (store.notifiedSince(now() - 3_600_000) >= maxPerHour) {
      log(`mail #${id}: high priority, but ${maxPerHour} notifications already this hour; it waits in the app`);
      return;
    }
    store.markNotified(id);
    await notify({
      sector: "secretary",
      kind: "priority-email",
      title: "Secretary",
      body: priorityLine(item),
      url: `/?open=mail/${id}`,
      dedupeKey: `mail:${item.message_id}`,
    }).catch(e => log(`mail #${id}: notify failed: ${e.message}`));
  }

  // ---- new messages from the service ----
  async function ingest(m: NewMessage): Promise<void> {
    let parsed: ParsedMail;
    if (m.raw) {
      try {
        parsed = (await parseRaw(new Uint8Array(Buffer.from(m.raw, "base64")))).parsed;
      } catch (e) {
        log(`mail ${m.account}/${m.mailbox} #${m.uid}: can't parse (${(e as Error).message}); keeping a placeholder`);
        parsed = unreadable();
      }
    } else return;
    const src = { account: m.account, mailbox: m.mailbox, uidvalidity: m.uidvalidity, uid: m.uid };
    const r = store.ingest(src, parsed, {
      receivedAt: m.receivedAt || now(),
      size: m.size || 0,
      backfill: !!m.backfill,
      truncated: !!m.truncated,
      snippet: snippet(parsed),
      ...(typeof m.seen === "boolean" ? { seen: m.seen } : {}),
      ...(m.role === "sent" ? { sent: true } : {}),
    });
    if (r.kind === "repeat") return;
    // The owner's reply (in Sent) closes the mail it answers; mail that comes in after the reply is
    // checked the same way, since Sent and the inbox arrive in any order.
    const replied = store.markReplied(r.itemId);
    if (replied.length) {
      log(`mail: ${replied.length} message(s) marked replied`);
      for (const id of replied) publish("mail", id);
      const tasks = store.closeReplyTasks(replied);
      if (tasks.length) { log(`mail: ${tasks.length} reply task(s) checked off`); for (const id of tasks) publish("tasks", id); }
    }
    if (m.role === "sent") { publish("mail", r.itemId); return; } // the owner's own words: no triage, calendar or ping
    if (r.kind === "copy" && typeof m.seen === "boolean" && store.autoDone(r.itemId)) publish("mail", r.itemId);
    if (r.kind === "copy" && !r.newCalendar) return;
    publish("mail", r.itemId);
    const event: MailItem = {
      ...parsed, itemId: r.itemId, account: m.account, mailbox: m.mailbox, receivedAt: m.receivedAt || now(),
      backfill: !!m.backfill, update: r.kind === "copy",
    };
    // Callbacks run on their own: a slow one (the calendar asking the model) doesn't hold up mail.
    for (const cb of [...callbacks]) {
      void Promise.resolve().then(() => cb(event)).catch(e => log(`onMailItem callback failed: ${(e as Error).message}`));
    }
    if (r.kind === "new") enqueue(r.itemId, forTriage(parsed));
  }

  // ---- read state: which recent messages the owner has opened (or archived) in a mail app ----
  // The service answers from a read-only (EXAMINE) FETCH of FLAGS: looking never marks anything.
  // A service from before this existed says unknown_op; then this waits for the next one.
  let flagsUnsupported: string | null = null;
  let refreshing: Promise<{ checked: number; changed: number }> | null = null;

  async function checkSeen(): Promise<{ checked: number; changed: number }> {
    if (!client.subscribed || (client.version !== null && flagsUnsupported === client.version)) return { checked: 0, changed: 0 };
    const groups = new Map<string, SourceRow[]>();
    for (const s of store.seenSources(now() - SEEN_WINDOW)) {
      const k = `${s.account}\n${s.mailbox}\n${s.uidvalidity}`;
      (groups.get(k) ?? groups.set(k, []).get(k)!).push(s);
    }
    // Per item: read if any copy is, gone if every copy left the inbox, unread otherwise. An item
    // with a copy that couldn't be checked keeps what it had.
    const state = new Map<number, { read: boolean; present: boolean; unknown: boolean }>();
    const mark = (id: number, f: (x: { read: boolean; present: boolean; unknown: boolean }) => void) => {
      const x = state.get(id) ?? { read: false, present: false, unknown: false };
      f(x);
      state.set(id, x);
    };
    for (const rows of groups.values()) {
      const { account, mailbox, uidvalidity } = rows[0]!;
      for (let i = 0; i < rows.length; i += MAX_FLAGS_UIDS) {
        const chunk = rows.slice(i, i + MAX_FLAGS_UIDS);
        try {
          const r = await client.flags(account, mailbox, uidvalidity, chunk.map(s => s.uid));
          const seen = new Set(r.seen), missing = new Set(r.missing);
          for (const s of chunk) mark(s.item_id, x => { if (seen.has(s.uid)) x.read = true; if (!missing.has(s.uid)) x.present = true; });
        } catch (e) {
          const msg = (e as Error).message;
          if (msg === "unknown_op") {
            flagsUnsupported = client.version;
            log(`mail: the mail watcher (${client.version}) can't report read state yet; update it to turn this on`);
            return { checked: 0, changed: 0 };
          }
          if (msg !== "uidvalidity_changed") log(`mail: read state for ${account}/${mailbox}: ${msg}`);
          for (const s of chunk) mark(s.item_id, x => { x.unknown = true; });
        }
      }
    }
    let changed = 0;
    for (const [id, x] of state) {
      const s: SeenState | null = x.read ? "read" : x.unknown ? null : x.present ? "unread" : "gone";
      if (s && store.setSeen(id, s)) { changed++; publish("mail", id); }
    }
    return { checked: state.size, changed };
  }

  const refreshSeen = () => (refreshing ??= checkSeen().finally(() => { refreshing = null; }));
  const seenEvery = opts.seenEveryMs ?? 90_000;
  let seenTimer: ReturnType<typeof setInterval> | null = null;
  let seenSoon: ReturnType<typeof setTimeout> | null = null;
  const seenAfterHello = () => {
    if (seenEvery === false || !connect) return;
    if (seenSoon) clearTimeout(seenSoon);
    seenSoon = setTimeout(() => { seenSoon = null; void refreshSeen().catch(e => log(`mail: read state: ${(e as Error).message}`)); }, 5_000);
  };

  // Where the watcher is: one someone else runs (HUB_MAIL_SOCKET), or ours.
  const external = opts.socketPath ?? (process.env.HUB_MAIL_SOCKET || undefined);
  const dataDir = opts.dataDir ?? join(process.env.XDG_DATA_HOME || join(process.env.HOME || homedir(), ".local", "share"), "argos");
  const socketPath = external ?? (opts.watcher && opts.watcher.socketPath) ?? defaultSocketPath(process.env, dataDir);
  const watcher = connect && !external && !opts.clientConnect && opts.watcher !== false
    ? new WatcherProcess({ accountsFile: opts.accountsFile ?? accountsFilePath(), log, ...(opts.watcher || {}), socketPath })
    : null;

  const client = new MailClient(socketPath, {
    log,
    onMessage: ingest,
    onHello: accounts => { store.setAccounts(accounts); flagsUnsupported = null; seenAfterHello(); },
    onStatus: states => store.setStates(states),
    cursors: () => store.cursors(),
    ...(opts.clientConnect ? { connect: opts.clientConnect } : {}),
  });

  const router = new Router(opts.allowedHosts ?? hostsFromEnv(), log);
  mailRoutes(router, { store, client, log, status: { enabled, error: () => watcher?.error ?? null } });
  notifyRoutes(router);
  router.mount(app);

  // Messages that arrived before a restart but weren't triaged yet.
  if (enabled) for (const item of store.pendingTriage()) enqueue(item.id, null);
  // The client only connects once the watcher is up (or someone else runs it); with the accounts
  // file refused there's nothing to connect to, and the app shows why.
  const watching = watcher ? watcher.start() : connect;
  if (watching) client.start();
  if (watching && seenEvery !== false) {
    seenTimer = setInterval(() => void refreshSeen().catch(e => log(`mail: read state: ${(e as Error).message}`)), seenEvery);
  }

  return {
    store, client, router, watcher, ingest,
    triageIdle: async () => {
      for (;;) {
        if (working) { await working; continue; }
        if (queue.length && !retryTimer && !stopped) { kick(); if (working) continue; }
        return;
      }
    },
    refreshSeen,
    stop: () => {
      stopped = true; client.stop(); watcher?.stop(); if (retryTimer) clearTimeout(retryTimer);
      if (seenTimer) clearInterval(seenTimer);
      if (seenSoon) clearTimeout(seenSoon);
    },
  };
}
