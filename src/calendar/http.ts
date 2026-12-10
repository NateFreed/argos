// The calendar's HTTP routes. Access rules match src/app.ts: the hub listens on loopback and
// the tailnet reaches it only through `tailscale serve`; GETs need nothing more, and every
// POST or PUT must be same-origin JSON under 8 KB (the same check as app.ts's checkPost). The
// ICS export at /cal/<token>.ics also needs the long random token.

import type { Calendar } from "./index";
import type { Merged } from "./dedupe";
import { dedupe } from "./dedupe";
import { answerEvent } from "./answers";
import { buildIcs } from "./export";
import { sourceNote } from "./reminders";
import { answerKey, loadChoices, nextWeekMonday, prefOf, prefsSummary, shownByDefault, shownWithOptions, signupHint, type Choices } from "./series";
import { ANSWERS, PREFS, type Answer, type EventRow, type Pref, type QuestionRow, type SeriesRow, type Status } from "./store";
import { addDays, isoInZone, localDate, parseDate, spokenDay, spokenTime, startOfLocalDay, utcToLocal } from "./tz";

// Same as app.ts.
const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "microphone=(self), camera=(), geolocation=()",
  "Content-Security-Policy":
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; " +
    "manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};
const MAX_BODY = 8 * 1024;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}
const fail = (status: number, error: string) => json({ error }, status);

/** The same check as app.ts's checkPost: no other site's page may POST here (CSRF), JSON only, 8 KB at most. */
export function checkPost(req: Request): Response | null {
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return fail(403, "cross_site");
  const origin = req.headers.get("origin");
  if (origin) {
    let o: string;
    try { o = new URL(origin).host; } catch { return fail(403, "bad_origin"); }
    const hosts = [req.headers.get("host"), req.headers.get("x-forwarded-host")].filter(Boolean);
    if (!hosts.includes(o)) return fail(403, "cross_origin");
  }
  if (!(req.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) return fail(415, "json_only");
  const len = Number(req.headers.get("content-length") || 0);
  if (len > MAX_BODY) return fail(413, "too_large");
  return null;
}

async function readBody(req: Request): Promise<Response | Record<string, unknown>> {
  const text = await req.text();
  if (text.length > MAX_BODY) return fail(413, "too_large");
  try {
    const v = JSON.parse(text || "{}");
    if (!v || typeof v !== "object" || Array.isArray(v)) return fail(400, "bad_json");
    return v as Record<string, unknown>;
  } catch { return fail(400, "bad_json"); }
}

const DAY = 86_400_000;
const MAX_RANGE_DAYS = 100;

/** from/to as local dates (YYYY-MM-DD) or ISO instants; or view (day|week|month) + date. */
export function parseRange(q: URLSearchParams, now: number, tz: string): { from: number; to: number } | string {
  const instant = (s: string): number | null => {
    if (parseDate(s)) return startOfLocalDay(s, tz);
    if (/^\d{4}-\d{2}-\d{2}T/.test(s)) { const t = Date.parse(s); return Number.isFinite(t) ? t : null; }
    return null;
  };
  const fromS = q.get("from"), toS = q.get("to");
  if (fromS || toS) {
    const from = fromS ? instant(fromS) : now;
    if (from === null) return "bad_from";
    const to = toS ? instant(toS) : from + 7 * DAY;
    if (to === null) return "bad_to";
    if (to <= from) return "to_before_from";
    if (to - from > MAX_RANGE_DAYS * DAY) return "range_too_long";
    return { from, to };
  }
  const view = q.get("view") ?? "day";
  const date = q.get("date") ?? localDate(now, tz);
  if (!parseDate(date)) return "bad_date";
  if (view === "day") return { from: startOfLocalDay(date, tz), to: startOfLocalDay(addDays(date, 1), tz) };
  const wd = (d: string) => utcToLocal(startOfLocalDay(d, tz) + 12 * 3_600_000, tz).wd;
  const monday = (d: string) => addDays(d, -((wd(d) + 6) % 7));
  if (view === "week") { const m = monday(date); return { from: startOfLocalDay(m, tz), to: startOfLocalDay(addDays(m, 7), tz) }; }
  if (view === "month") {
    const first = `${date.slice(0, 7)}-01`;
    const nextFirst = addDays(first, 32).slice(0, 7) + "-01";
    const start = monday(first);
    const lastDay = addDays(nextFirst, -1);
    const end = addDays(monday(lastDay), 7);
    return { from: startOfLocalDay(start, tz), to: startOfLocalDay(end, tz) };
  }
  return "bad_view";
}

function details(s: string | null): Record<string, unknown> | null {
  if (!s) return null;
  try { return JSON.parse(s); } catch { return null; }
}

export function eventJson(e: Merged, tz: string, courseNames: Map<string, string>) {
  const d = details(e.details);
  return {
    id: e.id,
    title: e.title,
    start: isoInZone(e.start, tz),
    end: isoInZone(e.end, tz),
    allDay: !!e.all_day,
    date: e.all_day ? e.start_date : localDate(e.start, tz),
    endDate: e.all_day ? e.end_date : null,
    location: e.location,
    course: e.course,
    courseName: (e.course && courseNames.get(e.course)) ?? (typeof d?.courseName === "string" ? d.courseName : null),
    kind: e.kind,
    source: e.source,
    status: e.status,
    provenance: e.provenance,
    url: e.url,
    details: d,
    alsoFrom: e.also.map(a => ({ id: a.id, source: a.source, status: a.status, provenance: a.provenance })),
  };
}

const VISIBLE: Status[] = ["confirmed", "tentative", "suggested"];
const WHO = /^[a-z][a-z0-9_-]{0,30}$/;

function description(e: EventRow): string | null {
  if (!e.details) return null;
  try { return (JSON.parse(e.details) as { description?: string | null }).description ?? null; } catch { return null; }
}

type ChoiceCtx = { choices: Choices; series: Map<string, SeriesRow>; questions: Map<string, QuestionRow> };

function questionJson(q: QuestionRow, tz: string) {
  return { id: q.id, kind: q.kind, title: q.title, body: q.body, why: q.why, dueBy: q.due_by === null ? null : isoInZone(q.due_by, tz), askedAt: isoInZone(q.asked_at, tz) };
}

/** What the owner has decided about a choice, and why it's being asked. Empty for plain events. */
function choiceJson(e: EventRow, cal: Calendar, ctx: ChoiceCtx) {
  const tz = cal.tz;
  const invite = e.source === "email-invite";
  if (!e.optional && !e.series_id && !invite) return {};
  const s = e.series_id ? ctx.series.get(e.series_id) : undefined;
  const pref = e.series_id ? ctx.choices.prefs.get(e.series_id) : undefined;
  const a = ctx.choices.answers.get(answerKey(e));
  const q = ctx.questions.get(answerKey(e));
  const signup = e.source === "feed-events" ? signupHint({ title: e.title, description: description(e), url: e.url, start: e.start }, tz) : null;
  const classified = invite ? cal.store.latestClassification("email-invite", e.feed, "invite") : null;
  return {
    optional: !!e.optional,
    series: s ? { id: s.id, title: s.title, pref: pref?.pref ?? "unset", setBy: pref?.set_by ?? null, setAt: pref?.set_at ? isoInZone(pref.set_at, tz) : null } : null,
    answer: a?.answer ?? null,
    answeredBy: a?.set_by ?? null,
    question: q ? questionJson(q, tz) : null,
    signup: signup ? { by: isoInZone(signup.by, tz), explicit: signup.explicit } : null,
    why: signup?.why ?? (classified ? `${classified.verdict}: ${classified.why}` : null),
  };
}

export function createRoutes(cal: Calendar) {
  const tz = cal.tz;

  function feedUrls(req: Request) {
    const host = (cal.origin ? new URL(cal.origin).host : null) ?? req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? "localhost";
    const path = `/cal/${cal.token.get()}.ics`;
    return {
      webcal: `webcal://${host}${path}`,
      https: `https://${host}${path}`,
      include: { deadlines: "deadlines=0 to leave out", study: "study=0 to leave out study blocks", suggested: "suggested=1 to add Interested? events", options: "options=1 to add events-calendar events you haven't said you're going to" },
      note: "Read-only. Anyone with this link on your tailnet can read the calendar; regenerate it to cut off old copies.",
    };
  }

  function choiceCtx(): ChoiceCtx {
    return {
      choices: loadChoices(cal.store),
      series: new Map(cal.store.allSeries().map(s => [s.id, s])),
      questions: new Map(cal.store.openQuestions().map(q => [`${q.source}\u0000${q.source_uid}`, q])),
    };
  }

  function full(e: Merged, ctx: ChoiceCtx, names = cal.store.courseNames()) {
    return { ...eventJson(e, tz, names), ...choiceJson(e, cal, ctx) };
  }

  return async function route(req: Request): Promise<Response | null> {
    const url = new URL(req.url);
    const path = url.pathname;
    const now = cal.now();
    const q = url.searchParams;

    if (path.startsWith("/cal/")) {
      if (req.method !== "GET" && req.method !== "HEAD") return null;
      const m = /^\/cal\/([A-Za-z0-9_-]{32,128})\.ics$/.exec(path);
      if (!m || !cal.token.check(m[1]!)) {
        return new Response("Not found", { status: 404, headers: { ...SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" } });
      }
      const choices = loadChoices(cal.store);
      const show = q.get("options") === "1" ? shownWithOptions : shownByDefault;
      const rows = cal.store.range(now - 90 * DAY, now + 400 * DAY, VISIBLE).filter(r => show(r, choices));
      const body = buildIcs(dedupe(rows), {
        name: cal.box, tz, now,
        deadlines: q.get("deadlines") !== "0", studyBlocks: q.get("study") !== "0", suggestions: q.get("suggested") === "1",
      });
      return new Response(req.method === "HEAD" ? null : body, {
        headers: { ...SECURITY_HEADERS, "Content-Type": "text/calendar; charset=utf-8", "Cache-Control": "no-cache", "Content-Disposition": 'inline; filename="calendar.ics"' },
      });
    }

    if (path === "/api/jobs") return req.method === "GET" ? json({ jobs: cal.scheduler.list() }) : null;
    const settingsPath = path === "/api/settings/calendar";
    if (!path.startsWith("/api/calendar") && !path.startsWith("/api/deadlines") && !settingsPath) return null;

    if (req.method === "GET") {
      if (settingsPath) return json(cal.store.settings());
      if (path === "/api/calendar") {
        const r = parseRange(q, now, tz);
        if (typeof r === "string") return fail(400, r);
        const statuses = q.get("suggested") === "0" ? VISIBLE.filter(s => s !== "suggested") : VISIBLE;
        const ctx = choiceCtx();
        const show = q.get("options") === "1" ? shownWithOptions : shownByDefault;
        const rows = cal.store.range(r.from, r.to, statuses).filter(e => show(e, ctx.choices));
        const names = cal.store.courseNames();
        const events = dedupe(rows).map(e => full(e, ctx, names));
        return json({ tz, from: isoInZone(r.from, tz), to: isoInZone(r.to, tz), now: isoInZone(now, tz), options: q.get("options") === "1", events });
      }
      if (path === "/api/calendar/options") {
        const week = q.get("week") ?? nextWeekMonday(now, tz);
        if (!parseDate(week)) return fail(400, "bad_week");
        const r = parseRange(new URLSearchParams({ view: "week", date: week }), now, tz) as { from: number; to: number };
        const ctx = choiceCtx();
        const open = (e: EventRow) => !ctx.choices.answers.has(answerKey(e)) && e.status !== "cancelled";
        // The week's choices still undecided (series unset or ask, or an optional/unclear invite)...
        const inWeek = cal.store.range(r.from, r.to, ["confirmed", "tentative"])
          .filter(e => e.optional && open(e) && (e.series_id ? ["unset", "ask"].includes(prefOf(e, ctx.choices)) : true));
        // ...and later events whose sign-up closes before the week ends, whatever their series says (bar never-ask).
        const signups = cal.store.bySource("feed-events", r.to, now + 120 * DAY).filter(e => {
          if (!open(e) || prefOf(e, ctx.choices) === "not_interested") return false;
          const h = signupHint({ title: e.title, description: description(e), url: e.url, start: e.start }, tz);
          return !!h && h.by > now && h.by < r.to;
        });
        const names = cal.store.courseNames();
        const options = dedupe([...inWeek, ...signups]).map(e => full(e, ctx, names));
        return json({ tz, week: { from: isoInZone(r.from, tz), to: isoInZone(r.to, tz) }, options });
      }
      if (path === "/api/calendar/series") {
        const ctx = choiceCtx();
        const upcoming = cal.store.bySource("feed-events", now, now + 120 * DAY);
        return json({
          series: [...ctx.series.values()].map(s => {
            const mine = upcoming.filter(e => e.series_id === s.id);
            const p = ctx.choices.prefs.get(s.id);
            return { id: s.id, title: s.title, organizer: s.organizer, location: s.location, pref: p?.pref ?? "unset", setBy: p?.set_by ?? null,
              setAt: p?.set_at ? isoInZone(p.set_at, tz) : null, upcoming: mine.length, next: mine[0] ? isoInZone(mine[0].start, tz) : null };
          }),
        });
      }
      if (path === "/api/calendar/series/summary") {
        const text = prefsSummary(cal.store);
        if (q.get("format") === "text") return new Response(text + "\n", { headers: { ...SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
        return json({ summary: text });
      }
      if (path === "/api/calendar/questions") {
        const ctx = choiceCtx();
        const names = cal.store.courseNames();
        return json({
          questions: cal.store.openQuestions().flatMap(qr => {
            const e = cal.store.bySourceUid(qr.source, qr.source_uid);
            return e ? [{ ...questionJson(qr, tz), event: full({ ...e, also: [] }, ctx, names) }] : [];
          }),
        });
      }
      const one = /^\/api\/calendar\/events\/(\d{1,12})$/.exec(path);
      if (one) {
        const e = cal.store.get(Number(one[1]));
        if (!e) return fail(404, "no_such_event");
        return json({ event: full({ ...e, also: [] }, choiceCtx()) });
      }
      if (path === "/api/calendar/classifications") {
        const limit = Math.min(Math.max(Number(q.get("limit") ?? 50) || 50, 1), 500);
        return json({
          classifications: cal.store.classifications(limit).map(c => ({ ...c, created_at: isoInZone(c.created_at, tz) })),
          corrections: cal.store.corrections(limit).map(c => ({ ...c, created_at: isoInZone(c.created_at, tz) })),
        });
      }
      if (path === "/api/calendar/suggestions") {
        const names = cal.store.courseNames();
        const pending = dedupe(cal.store.range(now, now + 400 * DAY, VISIBLE)).filter(e => e.status === "suggested");
        return json({ suggestions: pending.map(e => eventJson(e, tz, names)) });
      }
      if (path === "/api/deadlines/upcoming") {
        const days = Math.min(Math.max(Number(q.get("days") ?? 14) || 14, 1), 120);
        const names = cal.store.courseNames();
        const choices = loadChoices(cal.store);
        const rows = dedupe(cal.store.range(now, now + days * DAY, ["confirmed", "suggested"])).filter(e => e.kind === "deadline" && shownByDefault(e, choices));
        return json({
          tz, now: isoInZone(now, tz),
          deadlines: rows.map(e => {
            const j = eventJson(e, tz, names);
            const day = spokenDay(e.start, now, tz);
            const when = e.all_day ? day : `${day} at ${spokenTime(e.start, tz)}`;
            const doneAt = cal.store.doneAt(e.source, e.source_uid);
            return { ...j, due: j.start, dueLabel: when.charAt(0).toUpperCase() + when.slice(1), from: sourceNote(e).replace(/^ · /, "") || null,
              done: !!doneAt, doneAt: doneAt ? isoInZone(doneAt, tz) : null };
          }),
        });
      }
      if (path === "/api/calendar/status") {
        return json({
          tz,
          feeds: cal.store.feeds().map(f => ({
            name: f.name, source: f.source, events: f.event_count, lastCheckedAt: f.last_checked_at && new Date(f.last_checked_at).toISOString(),
            lastOkAt: f.last_ok_at && new Date(f.last_ok_at).toISOString(), lastStatus: f.last_status, lastError: f.last_error,
          })),
          configured: cal.configuredFeeds(),
          deadlines: { configured: !!cal.deadlinesScript, last: JSON.parse(cal.store.state("imported_deadlines_last") ?? "null") },
          counts: cal.store.counts(),
        });
      }
      if (path === "/api/calendar/export") return json(feedUrls(req));
      return null;
    }

    if (req.method === "PUT" && settingsPath) {
      const bad = checkPost(req);
      if (bad) return bad;
      const b = await readBody(req);
      if (b instanceof Response) return b;
      const keys = Object.keys(b);
      if (keys.some(k => k !== "eveningReminder") || (keys.length && typeof b.eveningReminder !== "boolean")) return fail(400, "bad_settings");
      const next = cal.store.saveSettings(keys.length ? { eveningReminder: b.eveningReminder as boolean } : {}, now);
      cal.log(`calendar: settings changed (evening reminder ${next.eveningReminder ? "on" : "off"})`);
      return json(next);
    }

    if (req.method !== "POST") return null;
    const sug = /^\/api\/calendar\/suggestions\/(\d{1,12})\/(accept|dismiss)$/.exec(path);
    const pref = /^\/api\/calendar\/series\/(s_[0-9a-f]{16})\/pref$/.exec(path);
    const ans = /^\/api\/calendar\/events\/(\d{1,12})\/answer$/.exec(path);
    const done = /^\/api\/deadlines\/(\d{1,12})\/(done|undone)$/.exec(path);
    const isRegen = path === "/api/calendar/export/regenerate";
    const isCorrection = path === "/api/calendar/corrections";
    if (!sug && !pref && !ans && !done && !isRegen && !isCorrection) return null;
    const bad = checkPost(req);
    if (bad) return bad;
    const b = await readBody(req);
    if (b instanceof Response) return b;
    const by = b.by === undefined ? "owner" : b.by;
    if (typeof by !== "string" || !WHO.test(by)) return fail(400, "bad_by");

    if (isRegen) {
      cal.token.regenerate();
      cal.log("calendar: export link regenerated");
      return json({ ok: true, ...feedUrls(req) });
    }
    if (sug) {
      const row = cal.store.resolveSuggestion(Number(sug[1]), sug[2] as "accept" | "dismiss", now);
      if (!row) return fail(404, "no_such_suggestion");
      return json({ ok: true, event: eventJson({ ...row, also: [] }, tz, cal.store.courseNames()) });
    }
    if (pref) {
      const s = cal.store.series(pref[1]!);
      if (!s) return fail(404, "no_such_series");
      if (!PREFS.includes(b.pref as Pref)) return fail(400, "bad_pref");
      // Never inferred: only the owner puts a series out of sight.
      if (b.pref === "not_interested" && by !== "owner") return fail(403, "only_owner_sets_not_interested");
      const note = typeof b.note === "string" ? b.note.slice(0, 300) : null;
      const before = cal.store.seriesPref(s.id);
      cal.store.setSeriesPref(s.id, b.pref as Pref, by, now, note);
      if (before.pref !== b.pref && before.set_by && before.set_by !== by) {
        cal.store.addCorrection({ classificationId: null, subject: "series", source: "feed-events", sourceUid: s.id, was: before.pref, now: b.pref as string, note, by }, now);
      }
      const p = cal.store.seriesPref(s.id);
      return json({ ok: true, series: { id: s.id, title: s.title, pref: p.pref, setBy: p.set_by, setAt: p.set_at ? isoInZone(p.set_at, tz) : null }, summary: prefsSummary(cal.store) });
    }
    if (ans) {
      const row = cal.store.get(Number(ans[1]));
      if (!row) return fail(404, "no_such_event");
      if (b.answer !== null && !ANSWERS.includes(b.answer as Answer)) return fail(400, "bad_answer");
      const r = answerEvent(cal.store, row, b.answer as Answer | null, by, now);
      return json({ ok: true, answered: r.rows.length, correction: r.correction, event: full({ ...cal.store.get(row.id)!, also: [] }, choiceCtx()) });
    }
    if (done) {
      const row = cal.store.get(Number(done[1]));
      if (!row || row.kind !== "deadline") return fail(404, "no_such_deadline");
      if (done[2] === "done") cal.store.markDone(row.source, row.source_uid, by, now);
      else cal.store.markUndone(row.source, row.source_uid);
      const at = cal.store.doneAt(row.source, row.source_uid);
      return json({ ok: true, id: row.id, done: !!at, doneAt: at ? isoInZone(at, tz) : null });
    }
    // A correction the owner states in words ("that wasn't optional"), tied to an event.
    const id = Number(b.eventId);
    const row = Number.isInteger(id) ? cal.store.get(id) : null;
    if (!row) return fail(404, "no_such_event");
    if (typeof b.now !== "string" || !b.now.trim() || b.now.length > 40) return fail(400, "bad_now");
    const subject = row.source === "email-invite" ? "invite" : row.series_id ? "series" : "event";
    const sourceUid = row.source === "email-invite" ? row.feed : row.source_uid;
    const c = cal.store.latestClassification(row.source, sourceUid);
    const cid = cal.store.addCorrection({
      classificationId: c?.id ?? null, subject, source: row.source, sourceUid, was: c?.verdict ?? (typeof b.was === "string" ? b.was.slice(0, 40) : null),
      now: b.now.trim(), note: typeof b.note === "string" ? b.note.slice(0, 500) : null, by,
    }, now);
    return json({ ok: true, id: cid });
  };
}
