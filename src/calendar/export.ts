// "Show this calendar in Apple Calendar": a read-only ICS feed of the composite calendar at
// /cal/<token>.ics. The token is a long random string kept in a 0600 file outside the repo
// (~/.config/argos/calendar-feed-token); regenerating it cuts off every old link.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Merged } from "./dedupe";

export class FeedToken {
  readonly file: string;
  constructor(configDir: string) {
    this.file = join(configDir, "calendar-feed-token");
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
  }

  /** The current token, made on first use. */
  get(): string {
    if (!existsSync(this.file)) return this.regenerate();
    if (statSync(this.file).mode & 0o077) chmodSync(this.file, 0o600);
    const t = readFileSync(this.file, "utf8").trim();
    if (!/^[A-Za-z0-9_-]{32,}$/.test(t)) return this.regenerate();
    return t;
  }

  /** A new token; the old link stops working at once. */
  regenerate(): string {
    const t = randomBytes(32).toString("base64url");
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, t + "\n", { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
    return t;
  }

  /** Constant-time comparison. */
  check(candidate: string): boolean {
    const want = Buffer.from(this.get());
    const got = Buffer.from(candidate);
    return got.length === want.length && timingSafeEqual(got, want);
  }
}

// ---------- writing ICS ----------

/** RFC 5545 §3.3.11 text escaping. */
export function escapeText(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
}

/** RFC 5545 §3.1: lines of at most 75 octets, continued with CRLF + space, never splitting a UTF-8 character. */
export function foldLine(line: string): string {
  const enc = new TextEncoder();
  if (enc.encode(line).length <= 75) return line;
  const out: string[] = [];
  let cur = "", curBytes = 0, limit = 75;
  for (const ch of line) {
    const b = enc.encode(ch).length;
    if (curBytes + b > limit) {
      out.push(cur);
      cur = "";
      curBytes = 0;
      limit = 74; // continuation lines start with a space
    }
    cur += ch;
    curBytes += b;
  }
  out.push(cur);
  return out.join("\r\n ");
}

function utcStamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

function dateValue(d: string): string {
  return d.replace(/-/g, "");
}

export type ExportOptions = {
  name: string;
  tz: string;
  deadlines: boolean;
  studyBlocks: boolean;
  suggestions: boolean;
  now?: number;
};

const CATEGORY: Record<string, string> = { class: "Class", deadline: "Deadline", event: "Event", invite: "Invite" };

/** A stable UID per (source, source_uid), so Apple Calendar keeps its copy across syncs. */
export function exportUid(source: string, sourceUid: string): string {
  return createHash("sha256").update(source).update("\u0000").update(sourceUid).digest("hex").slice(0, 32) + "@argos";
}

export function buildIcs(events: Merged[], o: ExportOptions): string {
  const now = o.now ?? Date.now();
  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//argos//composite calendar//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeText(o.name)}`,
    `X-WR-TIMEZONE:${o.tz}`,
    "REFRESH-INTERVAL;VALUE=DURATION:PT15M",
    "X-PUBLISHED-TTL:PT15M",
  ];
  for (const e of events) {
    if (e.kind === "deadline" && !o.deadlines) continue;
    if (e.source === "study-block" && !o.studyBlocks) continue;
    if (e.status === "suggested" && !o.suggestions) continue;
    if (!["confirmed", "tentative", "suggested"].includes(e.status)) continue;
    const title = e.status === "suggested" ? `${e.title} (Interested?)` : e.kind === "deadline" ? `Due: ${e.title}` : e.title;
    const desc = [e.provenance, e.course ? `Course: ${e.course}` : null, e.url,
      ...e.also.map(a => `Also: ${a.provenance}`)].filter(Boolean).join("\n");
    lines.push("BEGIN:VEVENT");
    lines.push(`UID:${exportUid(e.source, e.source_uid)}`);
    lines.push(`DTSTAMP:${utcStamp(Math.min(e.updated_at, now))}`);
    if (e.all_day && e.start_date) {
      lines.push(`DTSTART;VALUE=DATE:${dateValue(e.start_date)}`);
      if (e.end_date) lines.push(`DTEND;VALUE=DATE:${dateValue(e.end_date)}`);
    } else {
      lines.push(`DTSTART:${utcStamp(e.start)}`);
      if (e.end > e.start) lines.push(`DTEND:${utcStamp(e.end)}`);
    }
    lines.push(`SUMMARY:${escapeText(title)}`);
    if (e.location) lines.push(`LOCATION:${escapeText(e.location)}`);
    if (desc) lines.push(`DESCRIPTION:${escapeText(desc)}`);
    if (e.url && /^https:\/\/[^\s]+$/.test(e.url)) lines.push(`URL:${e.url}`);
    lines.push(`CATEGORIES:${CATEGORY[e.kind] ?? "Event"}`);
    lines.push(`STATUS:${e.status === "confirmed" ? "CONFIRMED" : "TENTATIVE"}`);
    lines.push(`TRANSP:${e.kind === "deadline" ? "TRANSPARENT" : "OPAQUE"}`);
    lines.push("END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return lines.map(foldLine).join("\r\n") + "\r\n";
}
