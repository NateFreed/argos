// Parses mail in the hub, not in the watcher that holds the credentials: in the advanced setup
// (separate user, docs/mail.md) a bug in a MIME parser fed by strangers then can't reach the
// passwords. postal-mime, no dependencies.

import PostalMime, { type Address, type Email } from "postal-mime";

export type Person = { name: string; address: string };

export type CalendarPart = { method: string | null; filename: string | null; content: string };
export type AttachmentInfo = { index: number; filename: string | null; mimeType: string; size: number; inline: boolean };

/** What onMailItem callbacks get, and what triage reads. All of it came from a stranger. */
export type ParsedMail = {
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
  subject: string;
  from: Person | null;
  replyTo: Person[];
  to: Person[];
  cc: Person[];
  /** The Date header, ms; null if missing or unreadable. */
  date: number | null;
  headers: { key: string; value: string }[];
  text: string;
  html: string | null;
  calendar: CalendarPart[];
  attachments: AttachmentInfo[];
  /** Mailing-list or bulk mail (List-Unsubscribe, Precedence: bulk/list/junk). */
  bulk: boolean;
  /** The receiving server says DMARC failed: the From line may be forged. */
  authFailed: boolean;
  /** Sent by a program, not typed by a person: Auto-Submitted, or a no-reply style address. */
  automated: boolean;
};

const MACHINE_SENDER = /^(no[-_.]?reply|do[-_.]?not[-_.]?reply|notifications?|notify|mailer-daemon|postmaster|bounces?|alerts?|automated|auto|system|news(letter)?|marketing|updates?)([-_.+].*)?$/i;

/** A no-reply style address: a program sent it. */
export function machineAddress(address: string | null | undefined): boolean {
  return MACHINE_SENDER.test((address ?? "").split("@")[0] ?? "");
}

const MSGID = /<[^<>\s]{1,250}>/g;

/** "<a@b>" form, or null. Message-IDs are compared exactly (the local part is case-sensitive). */
export function normalizeMessageId(v: string | null | undefined): string | null {
  if (!v) return null;
  const m = v.match(MSGID);
  if (m) return m[0];
  const bare = v.trim();
  return bare && !/\s/.test(bare) && bare.length <= 250 ? `<${bare.replace(/^<|>$/g, "")}>` : null;
}

function people(list: Address[] | Address | undefined): Person[] {
  const out: Person[] = [];
  for (const a of ([] as Address[]).concat(list ?? [])) {
    if (a.group) for (const m of a.group) out.push({ name: m.name || "", address: m.address || "" });
    else if (a.address) out.push({ name: a.name || "", address: a.address });
  }
  return out.filter(p => p.address).slice(0, 100);
}

function headerValues(headers: { key: string; value: string }[], key: string): string[] {
  return headers.filter(h => h.key === key).map(h => h.value);
}

function flags(headers: { key: string; value: string }[], from: Person | null) {
  const bulk = headerValues(headers, "list-unsubscribe").length > 0 || headerValues(headers, "list-id").length > 0 ||
    headerValues(headers, "precedence").some(v => /^\s*(bulk|list|junk)\b/i.test(v));
  // Only the topmost Authentication-Results counts: it's the one our own provider added.
  const ar = headerValues(headers, "authentication-results")[0] ?? "";
  const authFailed = /\bdmarc=fail\b/i.test(ar);
  const automated = headerValues(headers, "auto-submitted").some(v => !/^\s*no\b/i.test(v)) || machineAddress(from?.address);
  return { bulk, authFailed, automated };
}

function contentBytes(c: ArrayBuffer | Uint8Array | string): Uint8Array {
  if (typeof c === "string") return new TextEncoder().encode(c);
  return c instanceof Uint8Array ? c : new Uint8Array(c);
}

export function fromEmail(e: Email): ParsedMail {
  const headers = e.headers.slice(0, 500).map(h => ({ key: h.key, value: h.value.slice(0, 4000) }));
  const date = e.date ? Date.parse(e.date) : NaN;
  const calendar: CalendarPart[] = [];
  const attachments: AttachmentInfo[] = [];
  e.attachments.forEach((a, index) => {
    const bytes = contentBytes(a.content);
    if (a.mimeType === "text/calendar" || a.mimeType === "application/ics") {
      calendar.push({ method: a.method ?? null, filename: a.filename, content: new TextDecoder().decode(bytes).slice(0, 512 * 1024) });
    }
    attachments.push({ index, filename: a.filename, mimeType: a.mimeType, size: bytes.byteLength, inline: a.disposition === "inline" || !!a.related });
  });
  return {
    messageId: normalizeMessageId(e.messageId),
    inReplyTo: normalizeMessageId(e.inReplyTo),
    references: (e.references ?? "").match(MSGID)?.slice(0, 50) ?? [],
    subject: (e.subject ?? "").slice(0, 1000),
    from: people(e.from)[0] ?? null,
    replyTo: people(e.replyTo),
    to: people(e.to),
    cc: people(e.cc),
    date: Number.isFinite(date) ? date : null,
    headers,
    text: e.text ?? "",
    html: e.html ?? null,
    calendar,
    attachments,
    ...flags(headers, people(e.from)[0] ?? null),
  };
}

export async function parseRaw(raw: Uint8Array): Promise<{ parsed: ParsedMail; email: Email }> {
  const email = await PostalMime.parse(raw, { attachmentEncoding: "arraybuffer", maxNestingDepth: 50, maxPartCount: 2000 });
  return { parsed: fromEmail(email), email };
}

/** The bytes of attachment `index` from a message's source. */
export async function attachmentOf(raw: Uint8Array, index: number): Promise<{ filename: string | null; mimeType: string; bytes: Uint8Array } | null> {
  const { email } = await parseRaw(raw);
  const a = email.attachments[index];
  return a ? { filename: a.filename, mimeType: a.mimeType, bytes: contentBytes(a.content) } : null;
}

/** Plain text for the snippet and for triage: the text part, or the HTML with tags removed. */
export function plainText(p: ParsedMail): string {
  let t = p.text;
  if (!t.trim() && p.html) {
    t = p.html
      .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<br\s*\/?>|<\/p>|<\/div>|<\/li>|<\/tr>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  }
  return t.replace(/\r/g, "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

export function snippet(p: ParsedMail, max = 300): string {
  // Drop quoted replies, so the snippet shows what's new.
  const lines = plainText(p).split("\n").filter(l => !l.trimStart().startsWith(">"));
  const t = lines.join(" ").replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}
