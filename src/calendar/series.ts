// Events-calendar events (feed-events) are choices, not commitments. They're grouped into series (the
// Plato Reading Group, Opera Club, ...) and the owner gives each series a standing answer:
//   going           always on their calendar
//   ask             ask them each time
//   not_interested  hidden and never asked about again (only ever set by the owner)
//   unset           not decided yet
// and they can answer any single event: going, not_going, maybe. The event answer wins over
// the series preference.

import { createHash } from "node:crypto";
import { normTitle } from "./dedupe";
import type { Answer, AnswerRow, CalStore, EventInput, EventRow, Pref, PrefRow } from "./store";
import { addDays, localDate, localToUtc, parseDate, shortDate, spokenTime, utcToLocal } from "./tz";

/** "Booked in the Room Scheduler by someone@school.example.edu." -> someone@school.example.edu */
export function bookedBy(description: string | null | undefined): string | null {
  const m = /\bbooked\b[^.\n]{0,80}?\bby\s+([^\s<>()@,;]+@[a-z0-9.-]+\.[a-z]{2,})/i.exec(description ?? "");
  return m ? m[1]!.toLowerCase().replace(/\.$/, "") : null;
}

/** The title with the parts that change from one meeting to the next taken out. */
export function seriesTitle(title: string): string {
  return normTitle(
    title
      .replace(/\((?:cancel+ed|postponed|rescheduled|updated?)\)/gi, " ")
      .replace(/\b(?:week|session|part|meeting|class|day|no\.?|vol\.?)\s*#?\d+\b/gi, " ")
      .replace(/#\s*\d+\b/g, " ")
      .replace(/\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?\b/gi, " ")
      .replace(/\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/g, " "),
  );
}

// Titles made only of these words name a kind of thing, not one thing, so the organizer or
// the place has to tell two series apart ("Final Exam" in one room vs another).
const GENERIC = new Set([
  "test", "testing", "meeting", "meetings", "lunch", "dinner", "breakfast", "office", "hours", "exam", "exams", "final", "midterm",
  "review", "session", "club", "event", "practice", "reserved", "reservation", "booking", "room", "hold", "class", "seminar",
  "talk", "lecture", "workshop", "study", "group", "call", "zoom", "admissions", "tour", "info", "information", "open", "house",
  "social", "gathering", "team", "staff", "faculty", "student", "students", "and", "the", "a", "of", "for", "with",
]);

export function isGenericTitle(t: string): boolean {
  const words = t.split(" ").filter(Boolean);
  return words.length === 0 || words.every(w => GENERIC.has(w) || /^\d+$/.test(w));
}

/** What groups an event into a series: the feed's UID when it recurs (RRULE), else its
    normalized title, plus the organizer or place when the title alone is too generic. */
export function seriesKey(e: { uid: string; recurring: boolean; title: string; organizer: string | null; location: string | null }): string {
  if (e.recurring) return `uid:${e.uid}`;
  const t = seriesTitle(e.title);
  if (!isGenericTitle(t)) return `t:${t}`;
  if (e.organizer) return `t:${t}|o:${e.organizer.toLowerCase()}`;
  return `t:${t}|l:${normTitle(e.location ?? "")}`;
}

export function seriesIdFor(key: string): string {
  return `s_${createHash("sha256").update(key).digest("hex").slice(0, 16)}`;
}

/** Records the series behind a fresh sync of events-calendar rows. A series is named by its
    most common title (the shortest on a tie: "Plato Reading Group", not "... (Week 2)"). */
export function refreshSeries(store: CalStore, rows: (EventInput & { seriesKey?: string })[], now = Date.now()): number {
  const groups = new Map<string, (EventInput & { seriesKey?: string })[]>();
  for (const r of rows) if (r.seriesId) groups.set(r.seriesId, [...(groups.get(r.seriesId) ?? []), r]);
  for (const [id, list] of groups) {
    const count = new Map<string, number>();
    for (const r of list) count.set(r.title, (count.get(r.title) ?? 0) + 1);
    const title = [...count].sort((a, b) => b[1] - a[1] || a[0].length - b[0].length || a[0].localeCompare(b[0]))[0]![0];
    const last = list[list.length - 1]!;
    store.saveSeries({ id, source: last.source, key: last.seriesKey ?? id, title, organizer: last.organizer ?? null, location: last.location ?? null }, now);
  }
  return groups.size;
}

// ---------- sign-ups and RSVPs ----------

const SIGNUP = /\b(rsvps?|r\.s\.v\.p\.?|sign[\s-]?ups?|register|registration|reserve (?:a|your) (?:spot|seat|place)|tickets?|space is limited|limited (?:space|seating|seats|spots)|spots are limited|must (?:sign up|register|rsvp))\b/i;
const SIGNUP_LINK = /\b(?:docs\.google\.com\/forms|forms\.gle|eventbrite\.|lu\.ma\/|partiful\.com|signupgenius\.com)/i;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const BY = new RegExp(
  String.raw`\b(?:by|before|until|no later than|deadline(?: is|:)?|due)\s+(?:the\s+)?` +
  String.raw`(?:(?:mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)[a-z]*\.?,?\s+)?` +
  String.raw`(?:(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?|(\d{1,2})\/(\d{1,2})(?:\/\d{2,4})?|(mon|tue|wed|thu|fri|sat|sun)[a-z]*\b)` +
  String.raw`(?:,?\s*(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.))?`,
  "i",
);

export type Signup = {
  /** When the sign-up closes (UTC ms). The event's start when no date was given. */
  by: number;
  /** The text gave a date (else we only know it needs a sign-up). */
  explicit: boolean;
  /** "RSVP by Fri Jan 8" */
  why: string;
};

/** Does this event ask for a sign-up or RSVP, and by when? Read from its title, description and link. */
export function signupHint(e: { title: string; description?: string | null; url?: string | null; start: number }, tz: string): Signup | null {
  const text = `${e.title}\n${e.description ?? ""}\n${e.url ?? ""}`.replace(/\\n/g, "\n");
  const kw = SIGNUP.exec(text);
  const link = SIGNUP_LINK.test(text);
  if (!kw && !link) return null;
  const word = (kw?.[1] ?? "").toLowerCase();
  const verb = /rsvp|r\.s\.v\.p/.test(word) ? "RSVP" : /regist/.test(word) ? "Register" : /ticket/.test(word) ? "Get tickets" : "Sign up";
  const eventDate = localDate(e.start, tz);
  // Look for "by <date>" near the keyword first, then anywhere.
  const near = kw ? text.slice(kw.index, kw.index + 200) : "";
  const m = BY.exec(near) ?? BY.exec(text);
  let by: number | null = null;
  if (m) {
    const ev = parseDate(eventDate)!;
    let date: string | null = null;
    if (m[1] || m[3]) {
      const mo = m[1] ? MONTHS.indexOf(m[1].toLowerCase().slice(0, 3)) + 1 : Number(m[3]);
      const d = Number(m[1] ? m[2] : m[4]);
      for (const y of [ev.y, ev.y - 1]) {
        const s = `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
        if (parseDate(s) && s <= eventDate) { date = s; break; }
      }
    } else if (m[5]) {
      const want = WEEKDAYS.indexOf(m[5].toLowerCase().slice(0, 3));
      for (let i = 1; i <= 7; i++) {
        const s = addDays(eventDate, -i);
        const p = parseDate(s)!;
        if (new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay() === want) { date = s; break; }
      }
    }
    if (date) {
      let h = 23, mi = 59;
      if (m[6]) {
        h = Number(m[6]) % 12 + (/^p/i.test(m[8]!) ? 12 : 0);
        mi = m[7] ? Number(m[7]) : 0;
      }
      by = Math.min(localToUtc({ ...parseDate(date)!, h, mi, s: 0 }, tz), e.start);
      const at = m[6] ? ` at ${spokenTime(by, tz)}` : "";
      return { by, explicit: true, why: `${verb} by ${shortDate(by, tz)}${at}` };
    }
  }
  return { by: e.start, explicit: false, why: `${verb} needed (no deadline given)` };
}

// ---------- what shows ----------

export const answerKey = (r: Pick<EventRow, "source" | "source_uid">) => `${r.source}\u0000${r.source_uid}`;

export type Choices = { answers: Map<string, AnswerRow>; prefs: Map<string, PrefRow> };

export function loadChoices(store: CalStore): Choices {
  return { answers: store.answers(), prefs: store.prefs() };
}

export function prefOf(r: Pick<EventRow, "series_id">, c: Choices): Pref {
  return (r.series_id && c.prefs.get(r.series_id)?.pref) || "unset";
}

/** The owner's answer for the event, else what its series preference implies. */
export function effectiveAnswer(r: EventRow, c: Choices): Answer | null {
  const a = c.answers.get(answerKey(r));
  if (a) return a.answer;
  return prefOf(r, c) === "going" ? "going" : null;
}

/** The default calendar: everything that isn't a choice, plus the choices they're going to. */
export function shownByDefault(r: EventRow, c: Choices): boolean {
  const a = effectiveAnswer(r, c);
  if (!r.optional) return a !== "not_going";
  return a === "going";
}

/** With ?options=1: also the choices, except series they never wants to hear about. */
export function shownWithOptions(r: EventRow, c: Choices): boolean {
  if (shownByDefault(r, c)) return true;
  if (!r.optional) return false;
  const a = c.answers.get(answerKey(r));
  return !!a || prefOf(r, c) !== "not_interested";
}

// ---------- the plain-text summary for their notes ----------

/** "Always goes to: Opera Club, Plato Reading Group. Asks each time: Faculty Colloquium. Never ask about: Law Club Meeting." */
export function prefsSummary(store: CalStore): string {
  const prefs = store.prefs();
  const groups: Record<Exclude<Pref, "unset">, string[]> = { going: [], ask: [], not_interested: [] };
  for (const s of store.allSeries()) {
    const p = prefs.get(s.id)?.pref;
    if (p && p !== "unset") groups[p].push(s.title);
  }
  const parts: string[] = [];
  if (groups.going.length) parts.push(`Always goes to: ${groups.going.join(", ")}.`);
  if (groups.ask.length) parts.push(`Asks each time: ${groups.ask.join(", ")}.`);
  if (groups.not_interested.length) parts.push(`Never ask about: ${groups.not_interested.join(", ")}.`);
  return parts.length ? `Events calendar: ${parts.join(" ")}` : "Events calendar: no standing preferences yet.";
}

/** The Monday after this week (weeks start Monday, as in the week view). */
export function nextWeekMonday(now: number, tz: string): string {
  const today = localDate(now, tz);
  const wd = utcToLocal(now, tz).wd;
  return addDays(today, 7 - ((wd + 6) % 7));
}
