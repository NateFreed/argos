// One thing, one entry: when two sources describe the same event (a class that's also an
// invite, a deadline a course site lists and an email repeats), keep the most trustworthy one and
// note the others in its "also from" list.

import type { EventRow, Source } from "./store";

/** Most trustworthy first. Structured school data beats invites, which beat guesses from email. */
const PRIORITY: Source[] = [
  "feed-classes", "imported-deadlines", "manual", "email-invite", "study-block", "plan-block",
  "feed-personal", "feed-events", "feed-other", "found-in-email",
];

const rank = (r: EventRow) => (r.status === "suggested" ? 100 : 0) + PRIORITY.indexOf(r.source);

const STOP = new Set(["the", "a", "an", "and", "of", "for", "to", "in", "on", "at", "with", "your", "my", "due"]);

export function normTitle(s: string): string {
  return s
    .toLowerCase()
    .replace(/\b([a-z]{2,6}) ?(\d{2,4}[a-z]?)-\d+\b/g, "$1 $2") // HIST 115-2 -> hist 115
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function tokens(s: string): Set<string> {
  return new Set(normTitle(s).split(" ").filter(t => t.length > 1 && !STOP.has(t)));
}

/** Do two titles name the same thing? Equal after normalizing, one inside the other, or
    mostly the same words. */
export function sameTitle(a: string, b: string): boolean {
  const na = normTitle(a), nb = normTitle(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const [short, long] = na.length <= nb.length ? [na, nb] : [nb, na];
  if (short.length >= 5 && (` ${long} `).includes(` ${short} `)) return true;
  const ta = tokens(a), tb = tokens(b);
  if (!ta.size || !tb.size) return false;
  let both = 0;
  for (const t of ta) if (tb.has(t)) both++;
  return both / (ta.size + tb.size - both) >= 0.6;
}

const SLACK_MS = 5 * 60_000;

/** Same moment: same local day for all-day rows, start within 5 minutes otherwise. */
export function sameTime(a: Pick<EventRow, "all_day" | "start" | "start_date">, b: Pick<EventRow, "all_day" | "start" | "start_date">): boolean {
  if (a.all_day !== b.all_day) return false;
  if (a.all_day) return a.start_date === b.start_date;
  return Math.abs(a.start - b.start) <= SLACK_MS;
}

export function isDuplicate(a: EventRow, b: EventRow): boolean {
  if (a.source === b.source && a.feed === b.feed && a.source_uid !== b.source_uid && a.source !== "found-in-email") {
    return false; // two rows of one feed are two things (e.g. two sections at once), unless an email guess
  }
  return sameTime(a, b) && sameTitle(a.title, b.title);
}

export type Merged = EventRow & { also: EventRow[] };

/** Groups duplicates. Each group is represented by its most trustworthy row. */
export function dedupe(rows: EventRow[]): Merged[] {
  const sorted = [...rows].sort((a, b) => rank(a) - rank(b) || a.start - b.start || a.id - b.id);
  const kept: Merged[] = [];
  const buckets = new Map<string, Merged[]>(); // by local hour bucket, to keep this linear-ish
  const keys = (r: EventRow) => r.all_day ? [`d${r.start_date}`] : [Math.floor((r.start - SLACK_MS) / 3_600_000), Math.floor((r.start + SLACK_MS) / 3_600_000)].map(h => `t${h}`);
  for (const r of sorted) {
    let home: Merged | undefined;
    for (const k of new Set(keys(r))) {
      home = buckets.get(k)?.find(m => isDuplicate(m, r));
      if (home) break;
    }
    if (home) { home.also.push(r); continue; }
    const m: Merged = { ...r, also: [] };
    kept.push(m);
    for (const k of new Set(keys(r))) buckets.set(k, [...(buckets.get(k) ?? []), m]);
  }
  return kept.sort((a, b) => a.start - b.start || b.all_day - a.all_day || a.id - b.id);
}
