// Reads iCalendar (RFC 5545) text into concrete occurrences with UTC times.
// ical.js (pinned) does the parsing and the recurrence rules (RRULE, RDATE, EXDATE,
// RECURRENCE-ID overrides); the wall-clock-to-UTC step uses the system tz database.

import ICAL from "ical.js";
import { addDays, isIanaZone, localToUtc, pad } from "./tz";
import { hubTimeZone } from "../hubtz";

export type ParsedEvent = {
  uid: string;
  /** Unique within the file: the UID, or UID#<original start> for one occurrence of a series. */
  key: string;
  /** The occurrence's original start (UTC ISO), for recurring events and overrides. */
  recurrenceId: string | null;
  title: string;
  location: string | null;
  description: string | null;
  url: string | null;
  start: number;
  end: number;
  allDay: boolean;
  /** All-day events: local dates, end exclusive. */
  startDate: string | null;
  endDate: string | null;
  status: "confirmed" | "tentative" | "cancelled";
  sequence: number;
  organizer: string | null;
  organizerName: string | null;
  recurring: boolean;
  /** An override that came without its series (an invite update for one occurrence). */
  partial: boolean;
};

export type ParsedCalendar = {
  method: string | null;
  name: string | null;
  /** The zone used for times written without one ("floating"). */
  floatingTz: string;
  events: ParsedEvent[];
  warnings: string[];
};

export type ParseOptions = {
  /** Fallback zone for floating times when the file names none. */
  tz?: string;
  /** Only occurrences that overlap [from, to) are returned (UTC ms). */
  from?: number;
  to?: number;
  /** At most this many occurrences per series. */
  maxPerSeries?: number;
};

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_ITERATIONS = 20_000;

/** Windows zone names (Outlook, Exchange) for the zones the owner is likely to meet. */
const WINDOWS_ZONES: Record<string, string> = {
  "central standard time": "America/Chicago",
  "eastern standard time": "America/New_York",
  "mountain standard time": "America/Denver",
  "us mountain standard time": "America/Phoenix",
  "pacific standard time": "America/Los_Angeles",
  "alaskan standard time": "America/Anchorage",
  "hawaiian standard time": "Pacific/Honolulu",
  "gmt standard time": "Europe/London",
  "greenwich standard time": "Atlantic/Reykjavik",
  "w. europe standard time": "Europe/Berlin",
  "romance standard time": "Europe/Paris",
  "central europe standard time": "Europe/Budapest",
  "e. europe standard time": "Europe/Chisinau",
  "israel standard time": "Asia/Jerusalem",
  "india standard time": "Asia/Kolkata",
  "china standard time": "Asia/Shanghai",
  "tokyo standard time": "Asia/Tokyo",
  "aus eastern standard time": "Australia/Sydney",
  "utc": "UTC",
};

/** An IANA zone for a TZID as feeds write it, or null if it isn't one we can resolve. */
export function resolveTzid(tzid: string | null | undefined): string | null {
  if (!tzid) return null;
  let t = tzid.trim().replace(/^"|"$/g, "");
  if (/^(utc|z|gmt|etc\/utc|etc\/gmt)$/i.test(t)) return "UTC";
  if (isIanaZone(t) && t.includes("/")) return t;
  // Lotus/Mozilla style prefixes: "/mozilla.org/20050126_1/America/Chicago", "/America/Chicago"
  const tail = t.match(/([A-Za-z_]+\/[A-Za-z_+-]+(?:\/[A-Za-z_+-]+)?)$/)?.[1];
  if (tail && isIanaZone(tail)) return tail;
  const win = WINDOWS_ZONES[t.toLowerCase()];
  if (win) return win;
  // Some writers add a GMT offset label: "(UTC-06:00) Central Time (US & Canada)"
  if (/central time/i.test(t)) return "America/Chicago";
  if (/eastern time/i.test(t)) return "America/New_York";
  if (/mountain time/i.test(t)) return "America/Denver";
  if (/pacific time/i.test(t)) return "America/Los_Angeles";
  return null;
}

function timeParts(t: ICAL.Time) {
  return { y: t.year, m: t.month, d: t.day, h: t.hour, mi: t.minute, s: t.second };
}

/** The UTC instant of an ical.js time. `tzidHint` is the TZID written on the property: ical.js
    forgets it (and treats the time as floating) when the file has no VTIMEZONE for it. */
function toUtc(t: ICAL.Time, floatingTz: string, tzidHint: string | null = null): number {
  if (t.isDate) return localToUtc({ y: t.year, m: t.month, d: t.day, h: 0, mi: 0, s: 0 }, floatingTz);
  const zone = t.zone as ICAL.Timezone | undefined | null;
  const resolved = zone && zone !== ICAL.Timezone.localTimezone ? zone.tzid : null;
  const tzid = resolved ?? (t as unknown as { timezone?: string }).timezone ?? tzidHint ?? null;
  if (zone === ICAL.Timezone.utcTimezone || tzid === "UTC" || tzid === "Z") {
    return Date.UTC(t.year, t.month - 1, t.day, t.hour, t.minute, t.second);
  }
  if (!tzid || tzid === "floating") return localToUtc(timeParts(t), floatingTz);
  const iana = resolveTzid(tzid);
  if (iana === "UTC") return Date.UTC(t.year, t.month - 1, t.day, t.hour, t.minute, t.second);
  if (iana) return localToUtc(timeParts(t), iana);
  // A custom zone defined only by the file's VTIMEZONE: let ical.js apply it.
  if (zone && (zone as unknown as { component?: unknown }).component) return t.toUnixTime() * 1000;
  return localToUtc(timeParts(t), floatingTz);
}

function tzidOf(c: ICAL.Component, prop: string): string | null {
  const v = c.getFirstProperty(prop)?.getParameter("tzid");
  return typeof v === "string" ? v : null;
}

function dateString(t: ICAL.Time): string {
  return `${t.year}-${pad(t.month)}-${pad(t.day)}`;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Some feeds (course sites among them) put HTML entities in plain-text fields. */
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** Plain, single-spaced text without control characters, cut to `max`. */
export function cleanText(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const s = decodeEntities(v)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f​-‏‪-‮⁦-⁩]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return s ? s.slice(0, max) : null;
}

function cleanMultiline(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const s = decodeEntities(v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").replace(/\r\n?/g, "\n").trim();
  return s ? s.slice(0, max) : null;
}

function mailto(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.replace(/^mailto:/i, "").trim().toLowerCase();
  return /^[^\s@<>]+@[^\s@<>]+$/.test(s) ? s.slice(0, 200) : null;
}

function statusOf(c: ICAL.Component): ParsedEvent["status"] {
  const s = String(c.getFirstPropertyValue("status") ?? "").toUpperCase();
  if (s === "CANCELLED") return "cancelled";
  if (s === "TENTATIVE") return "tentative";
  return "confirmed";
}

/** Parses ICS text. Throws on text that isn't iCalendar at all. */
export function parseIcs(text: string, opts: ParseOptions = {}): ParsedCalendar {
  if (text.length > MAX_BYTES) throw new Error("calendar too large");
  if (!/BEGIN:VCALENDAR/i.test(text)) throw new Error("not an iCalendar file");
  const jcal = ICAL.parse(text);
  const roots: unknown[] = typeof (jcal as unknown[])[0] === "string" ? [jcal] : (jcal as unknown[]);
  const warnings: string[] = [];
  const events: ParsedEvent[] = [];
  const from = opts.from ?? -Infinity;
  const to = opts.to ?? Infinity;
  const maxPerSeries = opts.maxPerSeries ?? 1000;
  let method: string | null = null, name: string | null = null, floatingTz = opts.tz ?? hubTimeZone();

  for (const root of roots) {
    const cal = new ICAL.Component(root as never);
    if (cal.name !== "vcalendar") continue;
    method = method ?? (cal.getFirstPropertyValue("method") as string | null)?.toUpperCase() ?? null;
    name = name ?? cleanText(cal.getFirstPropertyValue("x-wr-calname"), 120);
    // Floating times: the calendar's own default zone if it names one, else the only
    // VTIMEZONE it defines (some course sites write local times this way), else the hub's zone.
    const zones = cal.getAllSubcomponents("vtimezone").map(z => String(z.getFirstPropertyValue("tzid") ?? ""));
    const declared = resolveTzid(cal.getFirstPropertyValue("x-wr-timezone") as string | null)
      ?? (zones.length === 1 ? resolveTzid(zones[0]) : null);
    if (declared && declared !== "UTC") floatingTz = declared;

    const byUid = new Map<string, { master: ICAL.Component | null; overrides: ICAL.Component[] }>();
    for (const c of cal.getAllSubcomponents("vevent")) {
      const uid = cleanText(c.getFirstPropertyValue("uid"), 400);
      if (!uid) { warnings.push("event without UID skipped"); continue; }
      const g = byUid.get(uid) ?? { master: null, overrides: [] };
      if (c.hasProperty("recurrence-id")) g.overrides.push(c);
      else if (!g.master) g.master = c;
      else warnings.push(`duplicate UID ${uid.slice(0, 40)}`);
      byUid.set(uid, g);
    }

    for (const [uid, g] of byUid) {
      try {
        if (g.master && (g.master.hasProperty("rrule") || g.master.hasProperty("rdate"))) {
          const ev = new ICAL.Event(g.master, { strictExceptions: false });
          for (const o of g.overrides) ev.relateException(o);
          const it = ev.iterator();
          const masterTz = tzidOf(g.master, "dtstart");
          let n = 0, guard = 0;
          for (let next = it.next(); next; next = it.next()) {
            if (++guard > MAX_ITERATIONS) { warnings.push(`series ${uid.slice(0, 40)} cut off`); break; }
            const rid = toUtc(next, floatingTz, masterTz);
            const d = ev.getOccurrenceDetails(next);
            const own = d.item.component !== g.master;
            const occ = build(uid, d.item.component, d.startDate, d.endDate, rid, true, floatingTz, !own);
            if (occ.start >= to && rid >= to) break;
            if (occ.status === "cancelled" && d.item.component !== g.master) continue; // a cancelled single occurrence
            if (occ.end < from || occ.start >= to) continue;
            if (occ.end === occ.start && occ.start < from) continue;
            events.push(occ);
            if (++n >= maxPerSeries) { warnings.push(`series ${uid.slice(0, 40)} has more than ${maxPerSeries} occurrences`); break; }
          }
        } else {
          if (g.master) {
            const ev = new ICAL.Event(g.master);
            const occ = build(uid, g.master, ev.startDate, ev.endDate, null, false, floatingTz);
            if (occ.end >= from && occ.start < to) events.push(occ);
          }
          // Overrides without their series: an update to one occurrence (invites send these).
          if (!g.master) {
            for (const o of g.overrides) {
              const ev = new ICAL.Event(o);
              const rid = toUtc(o.getFirstPropertyValue("recurrence-id") as ICAL.Time, floatingTz, tzidOf(o, "recurrence-id"));
              const occ = build(uid, o, ev.startDate, ev.endDate, rid, true, floatingTz);
              occ.partial = true;
              if (occ.end >= from && occ.start < to) events.push(occ);
            }
          }
        }
      } catch (e) {
        warnings.push(`event ${uid.slice(0, 40)} skipped: ${(e as Error).message.slice(0, 80)}`);
      }
    }
  }
  return { method, name, floatingTz, events, warnings };
}

function build(uid: string, c: ICAL.Component, startT: ICAL.Time, endT: ICAL.Time | null, rid: number | null,
  recurring: boolean, floatingTz: string, endFromStart = false): ParsedEvent {
  if (!startT) throw new Error("no DTSTART");
  // For a series' own occurrences ical.js computes the end from the start, in the start's zone.
  const startTz = tzidOf(c, "dtstart");
  const endTz = endFromStart ? startTz : tzidOf(c, "dtend") ?? startTz;
  const allDay = startT.isDate;
  let start: number, end: number, startDate: string | null = null, endDate: string | null = null;
  if (allDay) {
    startDate = dateString(startT);
    endDate = endT && endT.isDate && dateString(endT) > startDate ? dateString(endT) : addDays(startDate, 1);
    start = localToUtc({ ...parseYmd(startDate), h: 0, mi: 0, s: 0 }, floatingTz);
    end = localToUtc({ ...parseYmd(endDate), h: 0, mi: 0, s: 0 }, floatingTz);
  } else {
    start = toUtc(startT, floatingTz, startTz);
    end = endT ? toUtc(endT, floatingTz, endTz) : start;
    if (end < start) end = start;
  }
  const org = c.getFirstProperty("organizer");
  return {
    uid,
    key: rid === null ? uid : `${uid}#${new Date(rid).toISOString()}`,
    recurrenceId: rid === null ? null : new Date(rid).toISOString(),
    title: cleanText(c.getFirstPropertyValue("summary"), 300) ?? "(no title)",
    location: cleanText(c.getFirstPropertyValue("location"), 300),
    description: cleanMultiline(c.getFirstPropertyValue("description"), 2000),
    url: cleanText(c.getFirstPropertyValue("url"), 500),
    start, end, allDay, startDate, endDate,
    status: statusOf(c),
    sequence: Number(c.getFirstPropertyValue("sequence") ?? 0) || 0,
    organizer: mailto(org?.getFirstValue()),
    organizerName: cleanText(org?.getParameter("cn"), 120),
    recurring,
    partial: false,
  };
}

function parseYmd(s: string) {
  return { y: Number(s.slice(0, 4)), m: Number(s.slice(5, 7)), d: Number(s.slice(8, 10)) };
}
