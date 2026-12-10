// Builds the RFC 5322 message for a draft. The service builds it (not the hub) so the From line is
// always the account's own address and no header can be smuggled in through a field.
// Plain text only, UTF-8, base64 body.

import { randomBytes } from "node:crypto";
import type { DraftInput } from "../protocol";

export const MAX_DRAFT_TEXT = 200_000;
const MAX_RECIPIENTS = 50;
const ADDRESS = /^[^\s@<>()",;:\\[\]]+@[^\s@<>()",;:\\[\]]+\.[^\s@<>()",;:\\[\]]+$/;
const MSGID = /^<[^\s<>]{1,250}>$/;

export class DraftError extends Error {}

function noBreaks(s: string): string {
  return s.replace(/[\r\n\0]+/g, " ");
}

/** RFC 2047 encoded-word when needed, split so no word is longer than 75 characters. */
export function encodeHeaderText(s: string): string {
  const t = noBreaks(s);
  if (/^[\x20-\x7e]*$/.test(t)) return t;
  const words: string[] = [];
  let chunk = "";
  for (const ch of t) {
    if (Buffer.byteLength(chunk + ch, "utf8") > 45) { words.push(chunk); chunk = ""; }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map(w => `=?UTF-8?B?${Buffer.from(w, "utf8").toString("base64")}?=`).join("\r\n ");
}

function mailbox(m: { name?: string; address: string }): string {
  const address = m.address.trim();
  if (address.length > 254 || !ADDRESS.test(address)) throw new DraftError("bad_address");
  const name = m.name ? noBreaks(m.name).trim().slice(0, 100) : "";
  if (!name) return `<${address}>`;
  const shown = /^[\x20-\x7e]*$/.test(name) ? `"${name.replace(/["\\]/g, "\\$&")}"` : encodeHeaderText(name);
  return `${shown} <${address}>`;
}

function list(ms: { name?: string; address: string }[] | undefined): string | null {
  if (!ms || ms.length === 0) return null;
  return ms.map(mailbox).join(",\r\n ");
}

function wrap76(b64: string): string {
  return b64.replace(/.{1,76}/g, "$&\r\n");
}

export function checkDraft(d: unknown): DraftInput {
  if (!d || typeof d !== "object") throw new DraftError("draft_missing");
  const x = d as Record<string, unknown>;
  const people = (v: unknown, field: string) => {
    if (v === undefined) return undefined;
    if (!Array.isArray(v) || v.length > MAX_RECIPIENTS) throw new DraftError(`bad_${field}`);
    return v.map(p => {
      if (!p || typeof p !== "object" || typeof (p as { address?: unknown }).address !== "string") throw new DraftError(`bad_${field}`);
      const { name, address } = p as { name?: unknown; address: string };
      return { address, ...(typeof name === "string" && name ? { name } : {}) };
    });
  };
  const to = people(x.to, "to") ?? [];
  const cc = people(x.cc, "cc");
  if (typeof x.subject !== "string" || x.subject.length > 900) throw new DraftError("bad_subject");
  if (typeof x.text !== "string" || x.text.length > MAX_DRAFT_TEXT) throw new DraftError("bad_text");
  const inReplyTo = x.inReplyTo === undefined ? undefined : String(x.inReplyTo);
  if (inReplyTo !== undefined && !MSGID.test(inReplyTo)) throw new DraftError("bad_in_reply_to");
  let references: string[] | undefined;
  if (x.references !== undefined) {
    if (!Array.isArray(x.references) || x.references.length > 50) throw new DraftError("bad_references");
    references = x.references.map(String);
    if (!references.every(r => MSGID.test(r))) throw new DraftError("bad_references");
  }
  return { to, ...(cc ? { cc } : {}), subject: x.subject, text: x.text, ...(inReplyTo ? { inReplyTo } : {}), ...(references ? { references } : {}) };
}

/** The draft as bytes for IMAP APPEND, and its Message-ID. */
export function buildDraft(from: { name?: string; address: string }, input: DraftInput, now = new Date()): { raw: Buffer; messageId: string } {
  const d = checkDraft(input);
  const domain = from.address.split("@")[1] || "localhost";
  const messageId = `<${randomBytes(12).toString("hex")}.draft@${domain}>`;
  const headers: string[] = [
    `From: ${mailbox(from)}`,
  ];
  const to = list(d.to);
  if (to) headers.push(`To: ${to}`);
  const cc = list(d.cc);
  if (cc) headers.push(`Cc: ${cc}`);
  headers.push(
    `Subject: ${encodeHeaderText(d.subject)}`,
    `Date: ${now.toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: ${messageId}`,
  );
  if (d.inReplyTo) headers.push(`In-Reply-To: ${d.inReplyTo}`);
  const refs = d.references ?? (d.inReplyTo ? [d.inReplyTo] : []);
  if (refs.length) headers.push(`References: ${refs.join("\r\n ")}`);
  headers.push(
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
  );
  const body = wrap76(Buffer.from(d.text.replace(/\r?\n/g, "\r\n"), "utf8").toString("base64"));
  return { raw: Buffer.from(headers.join("\r\n") + "\r\n\r\n" + body, "utf8"), messageId };
}
