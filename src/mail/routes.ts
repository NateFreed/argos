// The mail API for the app.
//   GET  /api/mail/accounts                      whether mail is on, the accounts and how each watcher is doing
//   GET  /api/mail/items?q=&account=&priority=&needsReply=1&folder=inbox|sent|all&before=&limit=   newest first (inbox by default)
//   GET  /api/mail/items?order=priority&offset=&limit=                       high, normal, low (nothing left out)
//   POST /api/mail/items/:id/feedback            { priority, note? }: the owner's correction (stored to tune the rules)
//   POST /api/mail/items/:id/done                Done (kept on the hub, so every device and the Secretary see it)
//   POST /api/mail/items/:id/undone              not done after all (and never auto-done again)
//   GET  /api/mail/items/:id                     one item, with its body fetched through the mail watcher
//   GET  /api/mail/items/:id/attachments/:n      an attachment, always as a download
//   POST /api/mail/drafts                        save a draft (never sends)
//
// Bodies are a stranger's HTML: the API hands it over as data and the app must show it only in a
// sandboxed iframe (no scripts, no same-origin). Attachments are always served as downloads with
// a sandbox CSP, so an HTML attachment can't run on the app's origin.
//
// With HUB_MAIL=off the routes still answer (the list is just empty): accounts says
// { enabled: false }, and anything that needs the mailboxes fails with "mail_off".

import { publish } from "../events";
import type { MailClient } from "./client";
import { fail, json, SECURITY_HEADERS, type Router } from "./http";
import { attachmentOf, parseRaw, plainText, type ParsedMail, type Person } from "./parse";
import type { DraftInput } from "./protocol";
import type { ItemRow, MailStore, SourceRow } from "./store";

const MAX_DRAFT_BODY = 60 * 1024; // Bun.serve takes at most 64 KB

function summary(r: ItemRow, sources: SourceRow[]) {
  return {
    id: r.id,
    account: r.account,
    accounts: [...new Set(sources.map(s => s.account))],
    from: { name: r.from_name, address: r.from_addr },
    subject: r.subject,
    snippet: r.snippet,
    sentAt: r.sent_at,
    receivedAt: r.received_at,
    priority: r.priority,
    // Why it got that priority: the model's reason plus any rule that changed it.
    why: r.why,
    modelPriority: r.model_priority,
    confidence: r.confidence,
    corrected: r.corrected_at !== null,
    category: r.category,
    summary: r.summary,
    needsReply: r.needs_reply === null ? null : r.needs_reply === 1,
    dates: r.dates_json ? JSON.parse(r.dates_json) : [],
    attachments: JSON.parse(r.attachments_json).length,
    hasCalendar: r.has_calendar === 1,
    bulk: r.bulk === 1,
    authFailed: r.auth_failed === 1,
    // "on the box" vs a Claude decision (later steps); "rules" when the model wasn't usable.
    triage: { status: r.triage_status, by: r.triage_by },
    notified: r.notified_at !== null,
    // From the mailboxes: true read, false unread, null not known (no IMAP copy, or not checked yet).
    read: r.seen === 1 ? true : r.seen === 0 ? false : null,
    // false once every IMAP copy has left the inbox (archived or deleted in Mail).
    inInbox: r.seen !== 2,
    doneAt: r.done_at,
    // owner: they tapped Done. read: a security notice or code they had opened in Mail. replied: their reply is in Sent.
    doneBy: r.done_at ? r.done_by : null,
    // The owner sent it (from a Sent folder); then who to, since the sender is them.
    sent: r.sent === 1,
    ...(r.sent === 1 ? { to: JSON.parse(r.to_json) } : {}),
  };
}

function details(r: ItemRow) {
  return {
    messageId: r.message_id,
    inReplyTo: r.in_reply_to,
    replyTo: JSON.parse(r.reply_to_json),
    to: JSON.parse(r.to_json),
    cc: JSON.parse(r.cc_json),
    attachmentList: JSON.parse(r.attachments_json),
    truncated: r.truncated === 1,
  };
}

async function fetchParsed(client: MailClient, store: MailStore, itemId: number): Promise<{ parsed: ParsedMail; raw: Uint8Array } | { error: string }> {
  let error = "no_source";
  for (const s of store.sources(itemId)) {
    try {
      const r = await client.fetch(s.account, s.mailbox, s.uidvalidity, s.uid);
      if (r.raw) {
        const raw = new Uint8Array(Buffer.from(r.raw, "base64"));
        return { parsed: (await parseRaw(raw)).parsed, raw };
      }
    } catch (e) {
      error = (e as Error).message;
    }
  }
  return { error };
}

function people(v: unknown, field: string): Person[] | string {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > 50) return `bad_${field}`;
  const out: Person[] = [];
  for (const x of v) {
    if (typeof x === "string") out.push({ name: "", address: x });
    else if (x && typeof x === "object" && typeof (x as Person).address === "string") out.push({ name: typeof (x as Person).name === "string" ? (x as Person).name : "", address: (x as Person).address });
    else return `bad_${field}`;
  }
  return out;
}

export type MailStatus = {
  /** HUB_MAIL=on. */
  enabled: boolean;
  /** Why the watcher isn't running (e.g. the accounts file is readable by others), or null. */
  error: () => string | null;
};

export function mailRoutes(router: Router, d: { store: MailStore; client: MailClient; log: (m: string) => void; status?: MailStatus }): void {
  const { store, client, log } = d;
  const enabled = d.status?.enabled ?? true;

  router.add("GET", "/api/mail/accounts", () =>
    json({
      enabled,
      error: enabled ? d.status?.error() ?? null : null,
      connected: client.subscribed,
      serviceVersion: client.version,
      accounts: enabled ? store.accounts().map(a => ({
        id: a.id, kind: a.kind, label: a.label, address: a.address,
        state: client.subscribed ? a.state : "unknown", since: a.state_since, lastError: a.last_error,
      })) : [],
    }));

  router.add("GET", "/api/mail/items", (_req, { url }) => {
    const q = url.searchParams;
    const n = (k: string) => { const v = Number(q.get(k)); return Number.isInteger(v) && v > 0 ? v : undefined; };
    const priority = q.get("priority") ?? undefined;
    if (priority && !["high", "normal", "low"].includes(priority)) return fail(400, "bad_priority");
    const order = q.get("order") ?? "time";
    if (order !== "time" && order !== "priority") return fail(400, "bad_order");
    const folder = q.get("folder") ?? "inbox";
    if (folder !== "inbox" && folder !== "sent" && folder !== "all") return fail(400, "bad_folder");
    const rows = store.list({
      q: q.get("q")?.slice(0, 200) || undefined,
      account: q.get("account")?.slice(0, 40) || undefined,
      priority,
      needsReply: q.get("needsReply") === "1" || q.get("needsReply") === "true",
      before: n("before"),
      limit: n("limit"),
      order,
      offset: n("offset"),
      folder,
    });
    const items = rows.map(r => summary(r, store.sources(r.id)));
    if (order === "priority") return json({ items, nextOffset: rows.length ? (n("offset") ?? 0) + rows.length : null });
    return json({ items, next: rows.length ? rows.at(-1)!.id : null });
  });

  router.add("POST", "/api/mail/items/:id/feedback", (_req, { params, body, user }) => {
    const id = Number(params.id);
    if (!Number.isInteger(id) || !store.item(id)) return fail(404, "not_found");
    const p = body.priority;
    if (p !== "high" && p !== "normal" && p !== "low") return fail(400, "bad_priority");
    if (body.note !== undefined && (typeof body.note !== "string" || body.note.length > 500)) return fail(400, "bad_note");
    const note = typeof body.note === "string" ? body.note.replace(/[\p{Cc}\s]+/gu, " ").trim() || null : null;
    const row = store.feedback(id, p, note, user);
    log(`mail #${id}: priority set to ${p} by hand`);
    return json(summary(row!, store.sources(id)));
  });

  for (const [path, on] of [["done", true], ["undone", false]] as const) {
    router.add("POST", `/api/mail/items/:id/${path}`, (_req, { params }) => {
      const id = Number(params.id);
      if (!Number.isInteger(id) || !store.item(id)) return fail(404, "not_found");
      const row = store.setDone(id, on);
      publish("mail", id);
      return json(summary(row!, store.sources(id)));
    });
  }

  router.add("GET", "/api/mail/items/:id", async (_req, { params }) => {
    const id = Number(params.id);
    const item = Number.isInteger(id) ? store.item(id) : null;
    if (!item) return fail(404, "not_found");
    const out = { ...summary(item, store.sources(id)), ...details(item) };
    if (!enabled) return json({ ...out, body: null, bodyError: "mail_off" });
    const got = await fetchParsed(client, store, id);
    if ("error" in got) return json({ ...out, body: null, bodyError: got.error });
    return json({
      ...out,
      body: { text: plainText(got.parsed), html: got.parsed.html, calendar: got.parsed.calendar.map(c => ({ method: c.method, filename: c.filename })) },
      attachmentList: got.parsed.attachments.length ? got.parsed.attachments : out.attachmentList,
    });
  });

  router.add("GET", "/api/mail/items/:id/attachments/:n", async (_req, { params }) => {
    const id = Number(params.id), n = Number(params.n);
    if (!Number.isInteger(id) || !Number.isInteger(n) || n < 0 || !store.item(id)) return fail(404, "not_found");
    if (!enabled) return fail(503, "mail_off");
    const got = await fetchParsed(client, store, id);
    if ("error" in got) return fail(502, got.error);
    const a = await attachmentOf(got.raw, n);
    if (!a) return fail(404, "no_such_attachment");
    const name = (a.filename || `attachment-${n}`).replace(/[\p{Cc}"\\/]/gu, "_").slice(0, 150);
    return new Response(new Uint8Array(a.bytes), {
      headers: {
        ...SECURITY_HEADERS,
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename="${name.replace(/[^\x20-\x7e]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`,
        "Content-Security-Policy": "sandbox; default-src 'none'",
        "Cache-Control": "no-store",
      },
    });
  });

  // Save a draft. Either a reply (itemId: To, Subject, In-Reply-To and the account come from the
  // message) or a new message (account + to). The mail watcher builds the message with the
  // account's own From line and APPENDs it to that account's Drafts folder. Nothing is sent.
  router.add("POST", "/api/mail/drafts", async (_req, { body, user }) => {
    if (!enabled) return fail(503, "mail_off");
    if (typeof body.text !== "string" || body.text.length > 48 * 1024) return fail(400, "bad_text");
    const itemId = body.itemId === undefined ? null : Number(body.itemId);
    const item = itemId === null ? null : Number.isInteger(itemId) ? store.item(itemId) : null;
    if (itemId !== null && !item) return fail(404, "not_found");

    const account = typeof body.account === "string" ? body.account : item?.account ?? null;
    if (!account) return fail(400, "account_missing");
    if (!store.account(account)) return fail(400, "unknown_account");

    let to = people(body.to, "to");
    const cc = people(body.cc, "cc");
    if (typeof to === "string") return fail(400, to);
    if (typeof cc === "string") return fail(400, cc);
    if (to.length === 0 && item) {
      const replyTo = JSON.parse(item.reply_to_json) as Person[];
      to = replyTo.length ? replyTo : item.from_addr ? [{ name: item.from_name, address: item.from_addr }] : [];
    }
    let subject = typeof body.subject === "string" ? body.subject : item ? item.subject : "";
    if (body.subject === undefined && item && !/^re:/i.test(subject.trim())) subject = `Re: ${subject}`;
    const draft: DraftInput = {
      to: to.map(p => ({ address: p.address, ...(p.name ? { name: p.name } : {}) })),
      ...(cc.length ? { cc: cc.map(p => ({ address: p.address, ...(p.name ? { name: p.name } : {}) })) } : {}),
      subject: subject.slice(0, 900),
      text: body.text,
    };
    if (item && !item.message_id.endsWith("@no-message-id>")) {
      draft.inReplyTo = item.message_id;
      draft.references = [...(JSON.parse(item.references_json) as string[]).slice(-20), item.message_id];
    }
    try {
      const r = await client.saveDraft(account, draft);
      const id = store.recordDraft({ itemId: item?.id ?? null, account, folder: r.folder, messageId: r.messageId, to: draft.to, subject: draft.subject, savedBy: user, error: null });
      d.log(`mail: draft #${id} saved to ${account} ${r.folder}${user ? ` by ${user}` : ""}`);
      return json({ ok: true, draftId: id, account, folder: r.folder, messageId: r.messageId });
    } catch (e) {
      const msg = (e as Error).message;
      store.recordDraft({ itemId: item?.id ?? null, account, folder: null, messageId: null, to: draft.to, subject: draft.subject, savedBy: user, error: msg });
      return fail(msg === "mail_service_unavailable" ? 503 : 502, msg);
    }
  }, { maxBody: MAX_DRAFT_BODY });
}
