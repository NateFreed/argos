// The Study sector's back end (v1). Wiring (server.ts):  registerStudy(app, db, { jobs })
//   routes under /api/study/*, the planner job, courses and their notes, pace, readiness, Quiz me.
// Facts live in SQLite (the calendar's cal_* tables, core's tasks); prose lives in
// ~/notebook/courses/<code>.md. Nothing here sends anything anywhere; Gemma is the only model
// it calls, and it calls it only for Quiz me.

import type { Database } from "bun:sqlite";
import { checkPost } from "../calendar/http";
import { localModel, type ChatJson } from "../calendar/llm";
import { CalStore } from "../calendar/store";
import { addDays, isoInZone, localDate, spokenTime, startOfLocalDay, spokenDay, utcToLocal } from "../calendar/tz";
import { hubTimeZone } from "../hubtz";
import { migrate } from "./db";
import { boardAsk, dailyCap, httpWhereabouts, loadBus, logEngine, publish, type AskFn, type WhereaboutsFn } from "./hub";
import { appendNote, coursePath, draftCourse, readCourseNote, validCode } from "./notebook";
import { KINDS, minutesFor, normalizeKind, Pace, kindInfo } from "./pace";
import { blockJson, lastPlan, planView, runPlan, type BlockRow, type PlanState } from "./planner";
import { gradeAnswer, nextQuestion, readiness, record, results, GRADES, type Grade } from "./quiz";
import { TaskPort, workKey } from "./tasks";

export type StudyOptions = {
  tz?: string; box?: string; now?: () => number; log?: (m: string) => void;
  /** Gemma; null turns Quiz me off. */
  chat?: ChatJson | null;
  whereabouts?: WhereaboutsFn; ask?: AskFn;
  /** Start the replan watcher. Default true. */
  jobs?: boolean;
  capMin?: () => number;
};

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { ...SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
const fail = (status: number, error: string, extra: Record<string, unknown> = {}) => json({ error, ...extra }, status);

const DAY = 86_400_000;
const TEST_RE = /\b(exam|midterm|final|test|quiz)\b/i;

export class Study {
  readonly cal: CalStore;
  readonly tasks: TaskPort;
  readonly pace: Pace;
  private readonly fixedTz: string | null;
  get tz(): string { return this.fixedTz ?? hubTimeZone(); }
  readonly box: string;
  readonly now: () => number;
  readonly log: (m: string) => void;
  readonly chat: ChatJson | null;
  private whereabouts: WhereaboutsFn;
  private ask: AskFn;
  private capFn: () => number;
  private running: Promise<PlanState> | null = null;
  private again = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastFp = "";
  private lastForce = 0;
  private lastWhere = 0;

  constructor(readonly db: Database, o: StudyOptions = {}) {
    const env = process.env;
    migrate(db);
    this.cal = new CalStore(db);
    this.tasks = new TaskPort(db);
    this.pace = new Pace(db);
    this.fixedTz = o.tz ?? null;
    this.box = (o.box ?? env.HUB_BOX_NAME ?? "Argos").slice(0, 30);
    this.now = o.now ?? Date.now;
    this.log = o.log ?? (m => console.log(m));
    this.chat = o.chat !== undefined ? o.chat : (() => { try { return localModel(); } catch { return null; } })();
    this.whereabouts = o.whereabouts ?? httpWhereabouts;
    this.ask = o.ask ?? boardAsk;
    this.capFn = o.capMin ?? (() => dailyCap(db));
  }

  // ---------- the plan job ----------

  /** Runs the planner now (one at a time; a call during a run asks for one more pass after it). */
  async replan(): Promise<PlanState> {
    if (this.running) { this.again = true; return this.running; }
    this.running = (async () => {
      try {
        let st: PlanState;
        do {
          this.again = false;
          st = await runPlan({ db: this.db, cal: this.cal, tasks: this.tasks, pace: this.pace, tz: this.tz, now: this.now(), capMin: this.capFn(), box: this.box,
            whereabouts: this.whereabouts, ask: this.ask, log: this.log });
          logEngine(this.db, "nuc", "study plan");
        } while (this.again);
        return st;
      } finally { this.running = null; }
    })();
    return this.running;
  }

  private fingerprint(): string {
    const c = this.db.query(`SELECT COUNT(*) AS n, COALESCE(MAX(updated_at), 0) AS u FROM cal_events WHERE source NOT IN ('study-block', 'plan-block')`).get() as { n: number; u: number };
    return [this.tasks.fingerprint(), c.n, c.u, this.capFn(), localDate(this.now(), this.tz)].join("|");
  }

  /** Reruns the plan when tasks, deadlines or the calendar changed (checked every 20 s), and every 30 min as time passes. */
  start(everyMs = 20_000): void {
    if (this.timer) return;
    const tick = async () => {
      try {
        const fp = this.fingerprint();
        const now = this.now();
        const force = now - this.lastForce > 30 * 60_000;
        let whereChanged = false;
        if (now - this.lastWhere > 5 * 60_000) {
          this.lastWhere = now;
          if (this.tasks.open().some(t => t.needs)) {
            const segs = await this.whereabouts(now, now + 14 * DAY);
            const h = JSON.stringify(segs ?? null);
            const prev = this.db.query(`SELECT value FROM study_state WHERE key = 'whereabouts_hash'`).get() as { value: string } | null;
            if (prev && prev.value !== h) whereChanged = true;
            this.db.query(`INSERT INTO study_state (key, value, updated_at) VALUES ('whereabouts_hash', $v, $now) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run({ v: h, now });
          }
        }
        if (fp !== this.lastFp || force || whereChanged) { this.lastFp = fp; this.lastForce = now; await this.replan(); this.lastFp = this.fingerprint(); }
      } catch (e) { this.log(`study plan failed: ${(e as Error).message}`); }
    };
    this.timer = setInterval(() => void tick(), everyMs);
    (this.timer as { unref?: () => void }).unref?.();
    setTimeout(() => void tick(), 3000).unref?.();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }

  // ---------- courses ----------

  courseRows() {
    return this.db.query(`SELECT code, name, term, state, offering_id FROM cal_courses ORDER BY code`).all() as { code: string; name: string | null; term: string | null; state: string | null; offering_id: number | null }[];
  }

  deadlines(code: string | null, from: number, days: number) {
    const rows = this.cal.range(from, from + days * DAY, ["confirmed", "tentative"])
      .filter(r => r.kind === "deadline" && (code === null || r.course === code) && r.source !== "study-block" && this.cal.doneAt(r.source, r.source_uid) === null);
    const seen = new Set<string>();
    return rows.filter(r => { const k = `${r.course}|${r.title.toLowerCase()}|${r.start}`; if (seen.has(k)) return false; seen.add(k); return true; }).map(r => ({
      id: r.id, title: r.title, course: r.course, date: r.all_day && r.start_date ? r.start_date : localDate(r.start, this.tz), start: isoInZone(r.start, this.tz),
      days_left: Math.round((startOfLocalDay(localDate(r.start, this.tz), this.tz) - startOfLocalDay(localDate(from, this.tz), this.tz)) / DAY),
      source: r.source, provenance: r.provenance, is_test: TEST_RE.test(r.title), url: r.url,
    }));
  }

  courseSummary(c: { code: string; name: string | null; term: string | null; state: string | null }) {
    const now = this.now();
    const note = readCourseNote(c.code);
    const dl = this.deadlines(c.code, now, 60);
    const rd = readiness(this.db, c.code, now);
    const open = this.tasks.open().filter(t => t.course === c.code);
    return { code: c.code, name: c.name, term: c.term, state: c.state, active: !/closed/i.test(c.state ?? ""), has_notes: note.exists, draft: note.draft,
      next_deadline: dl[0] ?? null, deadlines: dl.length, open_tasks: open.length, readiness: rd.pct, answered: rd.answered };
  }

  async course(code: string) {
    const c = this.courseRows().find(x => x.code.toUpperCase() === code.toUpperCase());
    if (!c) return null;
    const now = this.now();
    const note = readCourseNote(c.code);
    const dl = this.deadlines(c.code, now, 120);
    const all = this.cal.range(now - 400 * DAY, now + 400 * DAY, ["confirmed", "tentative"]).filter(r => r.kind === "deadline" && r.course === c.code && r.source !== "study-block");
    const imported = all.filter(r => r.source === "imported-deadlines").length;
    const rd = readiness(this.db, c.code, now);
    const tests = dl.filter(d => d.is_test).map(d => ({ ...d, readiness: rd.pct }));
    return {
      ...this.courseSummary(c), note, deadline_list: dl,
      deadline_footer: all.length ? `From the deadline list${imported ? `: ${imported} of ${all.length} imported` : ""}.` : null,
      tests, readiness_detail: rd, quiz: results(this.db, c.code, 10),
      tasks: this.tasks.open().filter(t => t.course === c.code),
    };
  }

  /** Starts a course page from what the calendar knows: when the class meets and what's due. */
  startDraft(code: string, name: string | null, replace = false): "written" | "exists" {
    const now = this.now();
    // One line per weekly slot ("Mondays, 10 am · Room 204"), from the next four weeks of classes.
    const DAYS = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"];
    const meetings = [...new Set(this.cal.range(now - 7 * DAY, now + 28 * DAY, ["confirmed", "tentative"])
      .filter(r => r.kind === "class" && r.course === code && !r.all_day)
      .map(r => `${DAYS[utcToLocal(r.start, this.tz).wd]}, ${spokenTime(r.start, this.tz)}${r.location ? ` · ${r.location}` : ""}`))];
    const deadlines = this.deadlines(code, now, 120).map(d => `${d.date}: ${d.title}`);
    const r = draftCourse(code, name, { now, box: this.box, facts: { meetings, deadlines } }, replace);
    if (r === "written") publish("study", code);
    return r;
  }

  // ---------- focus blocks ----------

  block(id: number): BlockRow | null { return (this.db.query(`SELECT * FROM study_blocks WHERE id = $id`).get({ id }) as BlockRow) ?? null; }

  startBlock(id: number) {
    const b = this.block(id);
    if (!b) return null;
    const run = this.db.query(`SELECT id FROM study_blocks WHERE status = 'running' AND id != $id`).get({ id }) as { id: number } | null;
    if (run) return { error: "another_running", running: run.id } as const;
    this.db.query(`UPDATE study_blocks SET status = 'running', started_at = $now WHERE id = $id AND status IN ('planned','missed')`).run({ id, now: this.now() });
    publish("study", id);
    return { block: blockJson(this.block(id)!, this.tz) };
  }

  /** Stops a block. `minutes` and `units` are what the owner confirmed ("That took 70 min, right?"); otherwise the timer's. */
  async stopBlock(id: number, body: { minutes?: number; units?: number }) {
    const b = this.block(id);
    if (!b) return null;
    const now = this.now();
    const elapsed = b.started_at ? (now - b.started_at) / 60_000 : 0;
    const given = typeof body.minutes === "number" && body.minutes > 0 && body.minutes <= 600;
    const minutes = given ? body.minutes! : Math.round(elapsed * 10) / 10;
    const task = this.tasks.get(b.task_id);
    const kindId = normalizeKind(task?.kind, b.title);
    const key = workKey(b.title);
    const planned = b.units;
    const unitsDone = typeof body.units === "number" && body.units >= 0 ? body.units
      : planned ? Math.round(planned * Math.min(1, minutes >= b.minutes * 0.8 ? 1 : minutes / b.minutes)) : 0;
    const learn = minutes >= 5 && unitsDone > 0;
    if (learn) this.pace.record({ taskId: b.task_id, course: b.course, kind: kindId, key, minutes, units: unitsDone, blockId: b.id,
      source: !given ? "timer" : Math.abs(minutes - elapsed) <= 5 ? "confirmed" : "adjusted" }, now);
    this.db.query(`UPDATE study_blocks SET status = 'done', stopped_at = $now, actual_min = $min, actual_units = $u WHERE id = $id`).run({ id, now, min: minutes, u: unitsDone });
    let complete = false;
    if (task && unitsDone > 0) {
      const total = task.units_total ?? 0;
      const done = Math.min(total || Infinity, (task.units_done ?? 0) + unitsDone);
      this.tasks.update(task.id, { units_done: done }, now);
      complete = total > 0 && done >= total;
    }
    logEngine(this.db, "nuc", `focus block ${learn ? "timed" : "stopped"}`);
    publish("study", id);
    const est = this.pace.estimate(b.course, kindId, key);
    void this.replan().catch(e => this.log(`replan after block failed: ${(e as Error).message}`));
    const next = this.db.query(`SELECT * FROM study_blocks WHERE status = 'planned' AND date = $d AND start > $now ORDER BY start LIMIT 1`).get({ d: localDate(now, this.tz), now }) as BlockRow | null;
    return { block: blockJson(this.block(id)!, this.tz), minutes, units: unitsDone, learned: learn, task_complete: complete,
      pace: paceJson(est), last_block_today: !next, replanned: true };
  }

  skipBlock(id: number) {
    const b = this.block(id);
    if (!b) return null;
    this.db.query(`UPDATE study_blocks SET status = 'missed' WHERE id = $id AND status IN ('planned','running')`).run({ id });
    void this.replan().catch(() => {});
    return { block: blockJson(this.block(id)!, this.tz) };
  }

  // ---------- the overview ----------

  overview() {
    const now = this.now(), today = localDate(now, this.tz);
    const view = planView(this.db, this.tz, now, 14);
    const todayBlocks = view.days[0]?.blocks ?? [];
    const freeToday = this.freeToday(now);
    const courses = this.courseRows().map(c => this.courseSummary(c)).filter(c => c.active || c.open_tasks);
    const coming = this.deadlines(null, now, 14).slice(0, 12).map(d => ({ ...d, readiness: d.is_test && d.course ? readiness(this.db, d.course, now).pct : null }));
    const running = this.db.query(`SELECT * FROM study_blocks WHERE status = 'running' LIMIT 1`).get() as BlockRow | null;
    return { today, now: isoInZone(now, this.tz), blocks_today: todayBlocks, minutes_today: view.days[0]?.minutes ?? 0, free_today: freeToday,
      recommended: todayBlocks.map((b: any) => ({ block_id: b.id, title: b.title, course: b.course, why: b.why, start: b.start, minutes: b.minutes, est_low: b.est_low, est_high: b.est_high, units: b.units, unit: b.unit })),
      running: running ? blockJson(running, this.tz) : null, coming_up: coming, courses, warnings: view.state?.warnings ?? [], unplaced: view.state?.unplaced ?? [], plan_ran_at: view.state?.ran_at ?? null };
  }

  private freeToday(now: number): { start: string; end: string }[] {
    const today = localDate(now, this.tz);
    const lo = Math.max(now, startOfLocalDay(today, this.tz) + 8 * 3600_000), hi = startOfLocalDay(today, this.tz) + 21.5 * 3600_000;
    const busy = this.cal.range(lo, hi, ["confirmed", "tentative"]).filter(r => !r.all_day && r.end > r.start).map(r => [r.start, r.end] as const)
      .concat((this.db.query(`SELECT start, "end" FROM study_blocks WHERE date = $d AND status != 'missed'`).all({ d: today }) as { start: number; end: number }[]).map(b => [b.start, b.end] as const))
      .sort((a, b) => a[0] - b[0]);
    const out: { start: string; end: string }[] = [];
    let cur = lo;
    for (const [s, e] of busy) { if (s - cur >= 30 * 60_000) out.push({ start: isoInZone(cur, this.tz), end: isoInZone(s, this.tz) }); cur = Math.max(cur, e); }
    if (hi - cur >= 30 * 60_000) out.push({ start: isoInZone(cur, this.tz), end: isoInZone(hi, this.tz) });
    return out;
  }

  // ---------- pace ----------

  paceView() {
    const rows = this.pace.rows();
    return { kinds: KINDS.map(k => ({ id: k.id, label: k.label, unit: k.unit, units: k.units, default_rate: k.rate,
      rows: rows.filter(r => r.kind === k.id).map(paceJson) })) };
  }
}

export function paceJson(e: ReturnType<Pace["estimate"]>) {
  const k = kindInfo(e.kind);
  return { course: e.course, kind: e.kind, key: e.key, rate: round(e.rate), low: round(e.low), high: round(e.high), n: e.n, tight: e.tight, user_set: e.userSet,
    based_on: e.basedOn, default_rate: e.defaultRate, unit: k.unit, label: `${e.tight ? r1(e.rate) : `${r1(e.low)}–${r1(e.high)}`} min a ${k.unit}` };
}
const round = (n: number) => Math.round(n * 100) / 100;
const r1 = (n: number) => (n >= 1 ? Math.round(n * 10) / 10 : Math.round(n * 100) / 100);

type HubApp = { handle: (req: Request) => Promise<Response> };

export function registerStudy(app: HubApp, db: Database, opts: StudyOptions = {}): Study {
  const s = new Study(db, opts);
  void loadBus();
  const inner = app.handle;
  app.handle = async req => (await route(s, req)) ?? inner(req);
  if (opts.jobs !== false) s.start();
  return s;
}

async function body(req: Request): Promise<Record<string, unknown> | Response> {
  const text = await req.text();
  if (text.length > 8 * 1024) return fail(413, "too_large");
  try { const v = JSON.parse(text || "{}"); return v && typeof v === "object" && !Array.isArray(v) ? v : fail(400, "bad_json"); } catch { return fail(400, "bad_json"); }
}
const str = (v: unknown, max = 200) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() && Number.isFinite(Number(v)) ? Number(v) : null);

export async function route(s: Study, req: Request): Promise<Response | null> {
  const url = new URL(req.url);
  const path = url.pathname;
  if (!path.startsWith("/api/study")) return null;
  const q = url.searchParams, m = req.method, now = s.now();
  const rest = path.slice("/api/study".length).replace(/\/+$/, "") || "/";
  if (m !== "GET" && m !== "HEAD") { const bad = checkPost(req); if (bad) return bad; }
  let b: Record<string, unknown> = {};
  if (m === "POST" || m === "PUT" || m === "PATCH") { const r = await body(req); if (r instanceof Response) return r; b = r; }
  let mm: RegExpExecArray | null;

  try {
    if (rest === "/" && m === "GET") return json({ ok: true, plan: lastPlan(s.db), tasks_table: s.tasks.available() });

    // courses
    if (rest === "/courses" && m === "GET") return json({ courses: s.courseRows().map(c => s.courseSummary(c)) });
    if ((mm = /^\/courses\/([^/]+)$/.exec(rest)) && m === "GET") {
      const c = await s.course(decodeURIComponent(mm[1]!));
      return c ? json(c) : fail(404, "no_such_course");
    }
    if ((mm = /^\/courses\/([^/]+)\/draft$/.exec(rest)) && m === "POST") {
      const code = decodeURIComponent(mm[1]!);
      const c = s.courseRows().find(x => x.code === code);
      if (!c || !validCode(code)) return fail(404, "no_such_course");
      const r = s.startDraft(code, c.name, b.replace === true);
      return json({ result: r }, r === "written" ? 201 : 200);
    }
    if ((mm = /^\/courses\/([^/]+)\/notes$/.exec(rest)) && m === "POST") {
      const code = decodeURIComponent(mm[1]!);
      const section = b.section === "weak" ? "weak" : b.section === "covered" ? "covered" : null;
      const text = str(b.text, 300);
      if (!section || !text) return fail(400, "section_and_text");
      if (!s.courseRows().some(c => c.code === code)) return fail(404, "no_such_course");
      if (!appendNote(code, section, text)) return fail(409, "no_course_page_yet");
      publish("study", code);
      return json({ ok: true, note: readCourseNote(code) });
    }

    if (rest === "/overview" && m === "GET") return json(s.overview());

    // plan
    if (rest === "/plan" && m === "GET") {
      const days = Math.min(60, Math.max(1, num(q.get("days")) ?? 14));
      return json({ ...planView(s.db, s.tz, now, days), deadlines: s.deadlines(null, now, days) });
    }
    if (rest === "/plan/run" && m === "POST") { const st = await s.replan(); return json({ ok: true, state: st }); }
    if (rest === "/plan/week" && m === "GET") return json({ tz: s.tz, today: localDate(now, s.tz), from: localDate(now, s.tz), to: addDays(localDate(now, s.tz), 7) });

    // pace
    if (rest === "/pace" && m === "GET") return json(s.paceView());
    if (rest === "/pace" && m === "PUT") {
      const course = str(b.course, 40), kind = str(b.kind, 40), key = str(b.key, 80), rate = num(b.rate);
      if (!kind || !key || rate === null || rate <= 0 || rate > 600) return fail(400, "kind_key_rate");
      s.pace.setRate(course, kind, key, rate, now);
      publish("study");
      void s.replan().catch(() => {});
      return json(paceJson(s.pace.estimate(course, kind, key)));
    }
    if (rest === "/pace/reset" && m === "POST") {
      const course = str(b.course, 40), kind = str(b.kind, 40), key = str(b.key, 80);
      s.pace.clearRate(course, kind, key);
      publish("study");
      void s.replan().catch(() => {});
      return json(paceJson(s.pace.estimate(course, kind, key)));
    }
    if (rest === "/pace/estimate" && m === "GET") {
      let course = q.get("course") ?? "", kind = q.get("kind"), key = q.get("key") ?? "", units = num(q.get("units"));
      const tid = num(q.get("task_id"));
      if (tid !== null) {
        const t = s.tasks.get(tid);
        if (!t) return fail(404, "no_such_task");
        course = t.course ?? ""; kind = t.kind; key = workKey(t.title);
        units = units ?? Math.max(0, (t.units_total ?? 0) - (t.units_done ?? 0));
      }
      if (!key || units === null) return fail(400, "key_and_units");
      const e = s.pace.estimate(course, kind, key);
      const mins = minutesFor(e, units);
      return json({ pace: paceJson(e), units, minutes: mins, label: mins.range ? `${mins.low}–${mins.high} min` : `${mins.mid} min` });
    }

    // blocks
    if (rest === "/blocks/current" && m === "GET") {
      const r = s.db.query(`SELECT * FROM study_blocks WHERE status = 'running' LIMIT 1`).get() as BlockRow | null;
      return json({ block: r ? blockJson(r, s.tz) : null });
    }
    if ((mm = /^\/blocks\/(\d+)$/.exec(rest)) && m === "GET") {
      const r = s.block(Number(mm[1]));
      return r ? json({ block: blockJson(r, s.tz) }) : fail(404, "no_such_block");
    }
    if ((mm = /^\/blocks\/(\d+)\/(start|stop|skip)$/.exec(rest)) && m === "POST") {
      const id = Number(mm[1]);
      if (mm[2] === "start") {
        const r = s.startBlock(id);
        if (!r) return fail(404, "no_such_block");
        return "error" in r ? fail(409, r.error, { running: r.running }) : json(r);
      }
      if (mm[2] === "skip") { const r = s.skipBlock(id); return r ? json(r) : fail(404, "no_such_block"); }
      const r = await s.stopBlock(id, { minutes: num(b.minutes) ?? undefined, units: num(b.units) ?? undefined });
      return r ? json(r) : fail(404, "no_such_block");
    }

    // readiness and Quiz me
    if (rest === "/readiness" && m === "GET") {
      const code = q.get("course");
      if (code) return json(readiness(s.db, code, now));
      return json({ courses: s.courseRows().map(c => readiness(s.db, c.code, now)) });
    }
    if (rest === "/quiz/results" && m === "GET") return json({ results: results(s.db, q.get("course") ?? undefined, Math.min(200, num(q.get("limit")) ?? 50)) });
    if (rest === "/quiz/next" && m === "POST") {
      const code = str(b.course, 40);
      if (!s.courseRows().some(c => c.code === code)) return fail(404, "no_such_course");
      if (b.engine === "claude") return fail(501, "claude_quiz_goes_through_the_study_lead");
      if (!s.chat) return fail(503, "no_model");
      try {
        const out = await nextQuestion({ db: s.db, chat: s.chat, now }, code, str(b.topic, 80) || undefined);
        logEngine(s.db, "nuc", `quiz question ${code}`);
        return json(out);
      } catch (e) {
        if ((e as { code?: string }).code === "no_notes") return fail(409, "no_notes", { message: "There are no notes or syllabus text for this course yet." });
        return fail(502, "model_failed", { message: (e as Error).message });
      }
    }
    if ((mm = /^\/quiz\/(\d+)\/answer$/.exec(rest)) && m === "POST") {
      if (!s.chat) return fail(503, "no_model");
      try {
        const out = await gradeAnswer({ db: s.db, chat: s.chat, now }, Number(mm[1]), str(b.answer, 1500));
        if (!out) return fail(404, "no_such_question");
        logEngine(s.db, "nuc", `quiz graded ${out.course}`);
        publish("study", out.course);
        return json({ ...out, readiness: readiness(s.db, out.course, now) });
      } catch (e) { return fail(502, "model_failed", { message: (e as Error).message }); }
    }
    if (rest === "/quiz/record" && m === "POST") {
      // for the Study lead (Claude), which asked and graded a question itself
      const course = str(b.course, 40), grade = str(b.grade, 10) as Grade, question = str(b.question, 500);
      if (!s.courseRows().some(c => c.code === course) || !(grade in GRADES) || !question) return fail(400, "course_grade_question");
      const out = record(s.db, { course, topic: str(b.topic, 80) || null, question, answer: str(b.answer, 1500) || null, grade, feedback: str(b.feedback, 400) || null, engine: b.engine === "claude" ? "claude" : "nuc" }, now);
      publish("study", course);
      return json({ ...out, readiness: readiness(s.db, course, now) });
    }
  } catch (e) {
    return fail(500, "study_failed", { message: (e as Error).message });
  }
  return fail(404, "not_found");
}

export { spokenDay, coursePath };
