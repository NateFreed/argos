// Calendar feeds: ICS links (class times, an events calendar, your own calendar, anything
// else) and, optionally, deadlines printed by a script you point the hub at.
//
// Feeds are configured, never discovered: $HUB_CALENDAR_FEEDS (a JSON array) or, when that's
// unset, ~/.config/argos/feeds.json with the same shape:
//   [{ "name": "Classes", "kind": "classes", "url": "https://example.edu/classes.ics" },
//    { "name": "Campus events", "kind": "events", "url": "webcal://example.edu/events.ics" }]
// kind is "classes" (course times; "PHIL 101-2: Seminar" titles are read as course codes),
// "events" (choices: shown once you say you're going) or "personal" (shown as they are);
// anything else counts as "other". The config is read fresh on every run. Feed links are
// secrets: they are never logged, stored in the database or put in an error message.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { parseIcs, type ParsedEvent } from "./ics";
import { bookedBy, refreshSeries, seriesIdFor, seriesKey } from "./series";
import type { CalStore, EventInput, Kind, Source } from "./store";
import { localToUtc } from "./tz";
import { hubTimeZone } from "../hubtz";

export type Runner = (cmd: string[], opts: { timeoutMs: number; signal?: AbortSignal }) =>
  Promise<{ code: number; stdout: string; stderr: string }>;

/** Runs a program with a timeout (it inherits the hub's environment). The output is returned, never logged here. */
export const runProcess: Runner = async (cmd, opts) => {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env } });
  const kill = () => { try { proc.kill("SIGTERM"); } catch { /* gone */ } };
  const timer = setTimeout(kill, opts.timeoutMs);
  opts.signal?.addEventListener("abort", kill, { once: true });
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", kill);
  }
};

// ---------- configuration ----------

export type FeedKind = "classes" | "events" | "personal" | "other";
export type FeedConfig = { name: string; kind: FeedKind; url: string };
const KINDS: readonly FeedKind[] = ["classes", "events", "personal", "other"];

/** Checks a feed list. Problems name the entry (by position or name), never its link. */
export function validateFeeds(raw: unknown): { feeds: FeedConfig[]; problems: string[] } {
  if (!Array.isArray(raw)) return { feeds: [], problems: ["the feed list isn't a JSON array"] };
  const feeds: FeedConfig[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();
  raw.forEach((f, i) => {
    const x = (f && typeof f === "object" ? f : {}) as Record<string, unknown>;
    const name = typeof x.name === "string" ? x.name.trim().slice(0, 80) : "";
    const label = name ? `feed "${name}"` : `feed #${i + 1}`;
    if (!name) { problems.push(`${label} has no name`); return; }
    if (seen.has(name.toLowerCase())) { problems.push(`${label} appears twice`); return; }
    const kind = typeof x.kind === "string" ? x.kind.trim().toLowerCase() : "other";
    if (typeof x.url !== "string" || !x.url.trim()) { problems.push(`${label} has no url`); return; }
    seen.add(name.toLowerCase());
    feeds.push({ name, kind: (KINDS as readonly string[]).includes(kind) ? kind as FeedKind : "other", url: x.url.trim() });
  });
  return { feeds, problems };
}

/** The feeds to poll: $HUB_CALENDAR_FEEDS, else <configDir>/feeds.json, else none. */
export function loadFeeds(env: Record<string, string | undefined> = process.env, configDir?: string): { feeds: FeedConfig[]; problems: string[] } {
  const fromEnv = env.HUB_CALENDAR_FEEDS?.trim();
  const dir = configDir ?? join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config"), "argos");
  const file = join(dir, "feeds.json");
  let text: string;
  let where: string;
  if (fromEnv) { text = fromEnv; where = "HUB_CALENDAR_FEEDS"; }
  else if (existsSync(file)) {
    try { text = readFileSync(file, "utf8"); } catch (e) { return { feeds: [], problems: [`couldn't read feeds.json (${(e as NodeJS.ErrnoException).code ?? "error"})`] }; }
    where = "feeds.json";
    if (!text.trim()) return { feeds: [], problems: [] };
  } else return { feeds: [], problems: [] };
  let v: unknown;
  try { v = JSON.parse(text); } catch { return { feeds: [], problems: [`${where} isn't valid JSON`] }; }
  const r = validateFeeds(v);
  return { feeds: r.feeds, problems: r.problems.map(p => `${where}: ${p}`) };
}

const FEEDS: Record<FeedKind, { source: Source; kind: Kind; label: string }> = {
  classes: { source: "feed-classes", kind: "class", label: "Class schedule" },
  events: { source: "feed-events", kind: "event", label: "Events calendar" },
  personal: { source: "feed-personal", kind: "event", label: "Your calendar" },
  other: { source: "feed-other", kind: "event", label: "Calendar" },
};

export function feedInfo(f: Pick<FeedConfig, "name" | "kind">) {
  const info = FEEDS[f.kind] ?? FEEDS.other;
  return f.kind === "other" || !FEEDS[f.kind] ? { ...info, label: `Calendar “${f.name}”` } : info;
}

export const feedKey = (name: string) => `feed:${name}`;

const COURSE = /^([A-Z]{2,6}) ?(\d{2,4}[A-Z]?)(?:-(\d+))?:\s*(?:\[[^\]]*\]\s*)?(.*)$/;

/** "PHIL 101-2: [PHIL 101-2] Seminar" -> title "PHIL 101 Seminar", course "PHIL 101", section "PHIL 101-2". */
export function courseTitle(raw: string): { title: string; course: string | null; section: string | null } {
  const m = COURSE.exec(raw);
  if (!m) return { title: raw, course: null, section: null };
  const course = `${m[1]} ${m[2]}`;
  const rest = (m[4] ?? "").trim();
  return { title: rest ? `${course} ${rest}` : course, course, section: m[3] ? `${course}-${m[3]}` : course };
}

export function provenance(label: string, box: string): string {
  return `${label} · Collected on the ${box}`;
}

function feedRow(ev: ParsedEvent, info: ReturnType<typeof feedInfo>, box: string): EventInput & { seriesKey?: string } {
  const t = info.kind === "class" ? courseTitle(ev.title) : { title: ev.title, course: null, section: null };
  // Events-calendar events are choices: grouped into series, shown once the owner says they're going.
  const choice = info.source === "feed-events";
  const organizer = choice ? ev.organizer ?? bookedBy(ev.description) : null;
  const key = choice ? seriesKey({ uid: ev.uid, recurring: ev.recurring, title: ev.title, organizer, location: ev.location }) : undefined;
  return {
    ...(key ? { seriesKey: key, seriesId: seriesIdFor(key), optional: true, organizer } : {}),
    source: info.source,
    sourceUid: ev.key,
    title: t.title.slice(0, 200),
    start: ev.start, end: ev.end, allDay: ev.allDay, startDate: ev.startDate, endDate: ev.endDate,
    location: ev.location, course: t.course,
    kind: info.kind,
    status: ev.status === "cancelled" ? "cancelled" : ev.status === "tentative" ? "tentative" : "confirmed",
    provenance: provenance(info.label, box),
    url: ev.url && /^https:\/\//.test(ev.url) ? ev.url : null,
    details: t.section || ev.description ? { ...(t.section ? { section: t.section } : {}), ...(ev.description ? { description: ev.description.slice(0, 500) } : {}) } : null,
    sequence: ev.sequence,
  };
}

export type FeedDeps = {
  /** The configured feeds (see loadFeeds). */
  readFeeds: () => { feeds: FeedConfig[]; problems: string[] } | Promise<{ feeds: FeedConfig[]; problems: string[] }>;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
  log?: (m: string) => void;
  box?: string;
  tz?: string;
  signal?: AbortSignal;
};

const MAX_FEED_BYTES = 5 * 1024 * 1024;
const DAY = 86_400_000;

async function readLimited(res: Response, max: number): Promise<string> {
  const len = Number(res.headers.get("content-length") || 0);
  if (len > max) throw new Error("feed too large");
  const buf = await res.arrayBuffer();
  if (buf.byteLength > max) throw new Error("feed too large");
  return new TextDecoder().decode(buf);
}

export type FeedReport = { name: string; source: string; status: string; events?: number; added?: number; updated?: number; removed?: number };

/** One poll of every configured feed. Conditional GETs when the server sent validators; an
    unchanged body is not re-read (except once a day, so recurring events roll forward). */
export async function pollFeeds(store: CalStore, deps: FeedDeps): Promise<FeedReport[]> {
  const now = (deps.now ?? Date.now)();
  const log = deps.log ?? (() => {});
  const box = deps.box ?? "Argos";
  const { feeds, problems } = await deps.readFeeds();
  const reports: FeedReport[] = [];
  const failures: string[] = [...problems];
  const names = new Set(feeds.map(f => f.name));

  for (const feed of feeds) {
    const { name, url: link } = feed;
    const info = feedInfo(feed);
    const stored = store.feed(name);
    const prev = stored?.source === info.source ? stored : null; // a changed kind is read afresh
    const base = { name, source: info.source, last_checked_at: now };
    const url = link.replace(/^webcal:\/\//i, "https://");
    if (!/^https:\/\/[^\s/]+\//i.test(url)) {
      store.saveFeed({ ...base, last_error: "the configured link isn't an https or webcal link" });
      failures.push(`${name}: bad link`);
      continue;
    }
    const headers: Record<string, string> = { Accept: "text/calendar, */*;q=0.5", "User-Agent": "argos calendar" };
    if (prev?.etag) headers["If-None-Match"] = prev.etag;
    if (prev?.last_modified) headers["If-Modified-Since"] = prev.last_modified;
    let res: Response;
    try {
      res = await deps.fetch(url, { headers, redirect: "follow", signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(deps.signal ? [deps.signal] : [])]) });
    } catch (e) {
      // Bun's fetch errors can carry the URL: report only the kind of failure.
      const kind = (e as { code?: string; name?: string }).code ?? (e as Error).name ?? "error";
      store.saveFeed({ ...base, last_status: 0, last_error: `network error (${String(kind).slice(0, 40)})` });
      failures.push(`${name}: network error`);
      continue;
    }
    if (res.status === 304) {
      store.saveFeed({ ...base, last_status: 304, last_ok_at: now, last_error: null });
      reports.push({ name, source: info.source, status: "not modified" });
      continue;
    }
    if (!res.ok) {
      store.saveFeed({ ...base, last_status: res.status, last_error: `HTTP ${res.status}` });
      failures.push(`${name}: HTTP ${res.status}`);
      continue;
    }
    let text: string;
    try { text = await readLimited(res, MAX_FEED_BYTES); } catch (e) {
      store.saveFeed({ ...base, last_status: res.status, last_error: (e as Error).message });
      failures.push(`${name}: ${(e as Error).message}`);
      continue;
    }
    const hash = createHash("sha256").update(text).digest("hex");
    const validators = { etag: res.headers.get("etag"), last_modified: res.headers.get("last-modified") };
    if (prev?.content_hash === hash && prev.last_parsed_at && now - prev.last_parsed_at < DAY) {
      store.saveFeed({ ...base, ...validators, last_status: res.status, last_ok_at: now, last_error: null });
      reports.push({ name, source: info.source, status: "unchanged", events: prev.event_count ?? undefined });
      continue;
    }
    let events: ParsedEvent[];
    try {
      const parsed = parseIcs(text, { tz: deps.tz ?? hubTimeZone(), from: now - 365 * DAY, to: now + 548 * DAY });
      events = parsed.events;
      for (const w of parsed.warnings.slice(0, 3)) log(`${name}: ${w}`);
    } catch (e) {
      store.saveFeed({ ...base, last_status: res.status, last_error: `couldn't read the calendar: ${(e as Error).message.slice(0, 100)}` });
      failures.push(`${name}: not a calendar`);
      continue;
    }
    const rows = events.map(ev => feedRow(ev, info, box));
    // A feed that suddenly comes back empty is more likely a hiccup than a cleared calendar:
    // wait for the same empty answer twice before removing its events.
    const had = store.byFeed(feedKey(name)).length;
    if (rows.length === 0 && had >= 10 && prev?.suspect_hash !== hash) {
      store.saveFeed({ ...base, ...validators, suspect_hash: hash, last_status: res.status, last_error: `came back empty; keeping ${had} events until the next check agrees` });
      reports.push({ name, source: info.source, status: "empty, waiting" });
      continue;
    }
    const r = store.syncFeed(feedKey(name), rows, now);
    if (info.kind === "class") for (const c of new Set(rows.map(x => x.course).filter((x): x is string => !!x))) store.noteCourse(c, now);
    if (info.source === "feed-events") refreshSeries(store, rows, now);
    store.saveFeed({ ...base, ...validators, content_hash: hash, suspect_hash: null, last_status: res.status,
      last_parsed_at: now, last_ok_at: now, last_error: null, event_count: rows.length });
    reports.push({ name, source: info.source, status: "synced", events: rows.length, ...r });
  }

  // Feeds no longer configured: drop their events.
  for (const f of store.feeds()) {
    if (f.source.startsWith("feed-") && !names.has(f.name)) {
      const n = store.deleteFeed(feedKey(f.name));
      store.removeFeedRow(f.name);
      log(`feed "${f.name}" is no longer configured; removed ${n} events`);
    }
  }
  if (failures.length) throw new Error(failures.join("; "));
  return reports;
}

// ---------- imported deadlines ----------
//
// Optional: $HUB_DEADLINES_SCRIPT names any executable (run with no arguments, the hub's
// environment, 8 minutes at most) that prints due dates as JSON on stdout and exits 0:
//   {
//     "tz": "America/Chicago",                 optional; the zone of the "due" times (default: the hub's)
//     "courses": [                             one entry per course the script looked at
//       { "id": 901, "code": "PHIL 101", "name": "Intro to Philosophy", "term": "Spring 2027",
//         "state": "active", "ok": true, "error": null }     ok:false keeps that course's last dates
//     ],
//     "assignments": [
//       { "courseId": 901, "course": "PHIL 101", "courseName": "Intro to Philosophy", "id": 5,
//         "title": "Essay 1", "group": "Essays", "type": "paper", "points": 100, "extraCredit": false,
//         "due": "2027-01-11T23:59",             local time, YYYY-MM-DDTHH:MM[:SS]; null = no date
//         "dueText": "Jan 11, 11:59 pm", "status": "done" | null, "grade": "95" | null,
//         "url": "https://..." }               https only; anything else is dropped
//     ]
//   }
// ids are positive integers that stay the same between runs. Everything in the output is
// checked before use; unknown fields are ignored.

export type DeadlinesOutput = {
  tz?: string;
  courses: { id: number; code: string; name?: string | null; term?: string | null; state?: string | null; ok: boolean; error?: string | null }[];
  assignments: {
    courseId: number; course: string; courseName?: string | null; id: number; title: string; group?: string | null; type?: string | null;
    points?: number | null; extraCredit?: boolean; due?: string | null; dueText?: string | null; status?: string | null;
    grade?: string | null; url?: string | null;
  }[];
};

function str(v: unknown, max: number): string | null {
  return typeof v === "string" && v.trim() ? v.trim().replace(/\s+/g, " ").slice(0, max) : null;
}

function httpsUrl(v: unknown): string | null {
  if (typeof v !== "string" || v.length > 500) return null;
  try { const u = new URL(v); return u.protocol === "https:" ? u.href : null; } catch { return null; }
}

/** Checks the deadline script's JSON: every field is checked before use. */
export function validateDeadlines(raw: unknown): DeadlinesOutput {
  if (!raw || typeof raw !== "object") throw new Error("output isn't an object");
  const o = raw as Record<string, unknown>;
  if (!Array.isArray(o.courses) || !Array.isArray(o.assignments)) throw new Error("output lacks courses/assignments");
  const courses = o.courses.flatMap(c => {
    const x = (c ?? {}) as Record<string, unknown>;
    const id = Number(x.id), code = str(x.code, 40);
    if (!Number.isInteger(id) || id <= 0 || !code) return [];
    return [{ id, code, name: str(x.name, 200), term: str(x.term, 80), state: str(x.state, 80), ok: x.ok === true, error: str(x.error, 200) }];
  });
  const assignments = o.assignments.flatMap(a => {
    const x = (a ?? {}) as Record<string, unknown>;
    const courseId = Number(x.courseId), id = Number(x.id), title = str(x.title, 200), course = str(x.course, 40);
    if (!Number.isInteger(courseId) || !Number.isInteger(id) || !title || !course) return [];
    const due = str(x.due, 25);
    return [{
      courseId, id, title, course, courseName: str(x.courseName, 200), group: str(x.group, 100), type: str(x.type, 40),
      points: typeof x.points === "number" && Number.isFinite(x.points) ? x.points : null, extraCredit: x.extraCredit === true,
      due: due && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(due) ? due : null, dueText: str(x.dueText, 60),
      status: str(x.status, 40), grade: str(x.grade, 40), url: httpsUrl(x.url),
    }];
  });
  return { tz: str(o.tz, 60) ?? undefined, courses, assignments };
}

export function deadlineRows(out: DeadlinesOutput, courseId: number, box: string, tz = hubTimeZone()): EventInput[] {
  return out.assignments.filter(a => a.courseId === courseId && a.due).map(a => {
    const [d, t] = a.due!.split("T") as [string, string];
    const [hh, mm, ss] = t.split(":").map(Number) as [number, number, number?];
    const due = localToUtc({ y: Number(d.slice(0, 4)), m: Number(d.slice(5, 7)), d: Number(d.slice(8, 10)), h: hh, mi: mm, s: ss ?? 0 }, out.tz ?? tz);
    return {
      source: "imported-deadlines" as const,
      sourceUid: `${a.courseId}/${a.id}`,
      title: a.title,
      start: due, end: due,
      course: a.course,
      kind: "deadline" as const,
      provenance: provenance(`Imported deadlines, ${a.course}`, box),
      url: a.url,
      details: { points: a.points, group: a.group, type: a.type, status: a.status, grade: a.grade, courseName: a.courseName, dueText: a.dueText, extraCredit: a.extraCredit || undefined },
    };
  });
}

export type DeadlineDeps = {
  run: Runner;
  script: string;
  now?: () => number;
  log?: (m: string) => void;
  box?: string;
  tz?: string;
  signal?: AbortSignal;
};

const firstLine = (s: string) => s.trim().split("\n").filter(Boolean).pop()?.slice(0, 200) ?? "";

/** Runs the deadline script: each course's due dates, one sync group per course. */
export async function syncDeadlines(store: CalStore, deps: DeadlineDeps) {
  const now = (deps.now ?? Date.now)();
  const log = deps.log ?? (() => {});
  const box = deps.box ?? "Argos";
  const r = await deps.run([deps.script], { timeoutMs: 8 * 60_000, signal: deps.signal });
  if (r.code !== 0) throw new Error(`the deadline script exited ${r.code}: ${firstLine(r.stderr)}`);
  let parsed: DeadlinesOutput;
  try { parsed = validateDeadlines(JSON.parse(r.stdout)); } catch (e) { throw new Error(`the deadline script's output: ${(e as Error).message}`); }

  const result = { courses: 0, assignments: 0, added: 0, updated: 0, removed: 0, failed: [] as string[] };
  for (const c of parsed.courses) {
    store.saveCourse({ code: c.code, name: c.name ?? null, offeringId: c.id, term: c.term ?? null, state: c.state ?? null }, now);
    if (!c.ok) { result.failed.push(c.code); continue; } // keep what we had for a course the script couldn't read
    const rows = deadlineRows(parsed, c.id, box, deps.tz);
    const s = store.syncFeed(`imported-deadlines:${c.id}`, rows, now);
    result.courses++;
    result.assignments += rows.length;
    result.added += s.added; result.updated += s.updated; result.removed += s.removed;
  }
  store.setState("imported_deadlines_last", JSON.stringify({ at: now, ...result }), now);
  if (result.failed.length) log(`couldn't read: ${result.failed.join(", ")}`);
  return result;
}
