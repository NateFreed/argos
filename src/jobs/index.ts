// Scheduled jobs, scripts first (HUB-PLAN idea 4). A job is a function the hub calls on a
// schedule: `every: "15m"`, a cron expression in a time zone, or `after` another job. Each
// run starts fresh (no state is carried between runs by the scheduler), a job never overlaps
// itself, and every run is logged in jobs_runs for Settings › Schedules (GET /api/jobs).
//
//   registerJob({ name: "calendar-feeds", every: "15m", engine: "none", run: async () => { ... } })
//   registerJob({ name: "daily", cron: "30 5 * * *", catchUp: true, run })   // hub time; tz: "UTC" pins a zone
//   registerJob({ name: "after-daily", after: "daily", run })   // right after each scheduled run of "daily"

import type { Database } from "bun:sqlite";
import { localToUtc, utcToLocal } from "../calendar/tz";
import { hubTimeZone } from "../hubtz";

export type Engine = "none" | "gemma" | "haiku" | "sonnet" | "opus";

export type JobContext = {
  /** Aborted when the run passes its timeout or the hub stops. Long jobs should pass it on. */
  signal: AbortSignal;
  log: (m: string) => void;
  /** Why this run started: schedule, catch-up, manual, "after <job>", or what a caller passed to runNow. */
  trigger: string;
};

export type JobSpec = {
  name: string;
  /** "30s", "15m", "2h", "1d" */
  every?: string;
  /** Five fields: minute hour day-of-month month day-of-week. Also @hourly, @daily, @weekly. */
  cron?: string;
  /** For cron. Default: the hub's time zone (Settings › Time), which can change when the owner travels:
      the job then fires at the same local time in the new zone, never twice for one day's slot. */
  tz?: string;
  /** Run right after each scheduled (or catch-up) run of the named job ends, ok or not. */
  after?: string;
  /** For cron: if the hub was down at the last slot and no run has succeeded since, run once
      shortly after start-up (firstRunDelayMs). */
  catchUp?: boolean;
  /** Which model the job calls, if any. Shown in Settings › Schedules. */
  engine?: Engine;
  description?: string;
  /** Default 10 minutes. */
  timeoutMs?: number;
  /** For `every` jobs (and cron catch-up runs): wait this long after start-up. Default 10 s. */
  firstRunDelayMs?: number;
  run: (ctx: JobContext) => Promise<void>;
};

export type RunRow = {
  id: number;
  job: string;
  trigger: string;
  started_at: number;
  ended_at: number | null;
  ok: number | null;
  error: string | null;
};

type Job = {
  spec: JobSpec;
  everyMs: number | null;
  cron: Cron | null;
  tz: string;
  /** No fixed tz in the spec: tz tracks the hub zone. */
  follows: boolean;
  nextAt: number;
  /** The next scheduled run is a catch-up for a missed cron slot. */
  catchingUp: boolean;
  running: Promise<RunRow> | null;
  skipped: number;
};

const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function parseEvery(s: string): number {
  const m = /^(\d+)\s*(s|m|h|d)$/.exec(s.trim());
  if (!m) throw new Error(`bad interval "${s}" (use 30s, 15m, 2h or 1d)`);
  const ms = Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "s" | "m" | "h" | "d"];
  if (ms < 10_000) throw new Error("interval must be at least 10s");
  return ms;
}

// ---------- cron ----------

export type Cron = { minutes: number[]; hours: number[]; dom: Set<number> | null; months: Set<number>; dow: Set<number> | null };

const ALIASES: Record<string, string> = {
  "@hourly": "0 * * * *", "@daily": "0 0 * * *", "@midnight": "0 0 * * *", "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *", "@yearly": "0 0 1 1 *", "@annually": "0 0 1 1 *",
};
const MON = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DOW = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

function field(src: string, min: number, max: number, names?: string[]): Set<number> | null {
  if (src === "*" || src === "?") return null;
  const out = new Set<number>();
  const num = (t: string) => {
    const i = names ? names.indexOf(t.toLowerCase()) : -1;
    const n = i >= 0 ? i + (names === MON ? 1 : 0) : Number(t);
    if (!Number.isInteger(n)) throw new Error(`bad cron value "${t}"`);
    return n;
  };
  for (const part of src.split(",")) {
    const [range, stepS] = part.split("/");
    const step = stepS === undefined ? 1 : Number(stepS);
    if (!Number.isInteger(step) || step < 1) throw new Error(`bad cron step "${part}"`);
    let lo: number, hi: number;
    if (range === "*") { lo = min; hi = max; }
    else if (range!.includes("-")) { const [a, b] = range!.split("-"); lo = num(a!); hi = num(b!); }
    else { lo = num(range!); hi = stepS === undefined ? lo : max; }
    for (let v = lo; v <= hi; v += step) {
      const val = names === DOW && v === 7 ? 0 : v;
      if (val < min || val > max) throw new Error(`cron value ${v} out of range ${min}-${max}`);
      out.add(val);
    }
  }
  return out;
}

export function parseCron(expr: string): Cron {
  const e = ALIASES[expr.trim().toLowerCase()] ?? expr.trim();
  const parts = e.split(/\s+/);
  if (parts.length !== 5) throw new Error(`cron needs 5 fields: "${expr}"`);
  const all = (lo: number, hi: number) => Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
  const minutes = field(parts[0]!, 0, 59), hours = field(parts[1]!, 0, 23);
  return {
    minutes: minutes ? [...minutes].sort((a, b) => a - b) : all(0, 59),
    hours: hours ? [...hours].sort((a, b) => a - b) : all(0, 23),
    dom: field(parts[2]!, 1, 31),
    months: field(parts[3]!, 1, 12, MON) ?? new Set(all(1, 12)),
    dow: field(parts[4]!, 0, 7, DOW),
  };
}

/** The first time strictly after `after` that matches, in `tz`'s wall clock. */
export function nextCron(c: Cron, after: number, tz: string): number {
  const start = utcToLocal(after, tz);
  for (let i = 0; i < 400; i++) {
    const day = new Date(Date.UTC(start.y, start.m - 1, start.d + i));
    const y = day.getUTCFullYear(), m = day.getUTCMonth() + 1, d = day.getUTCDate(), wd = day.getUTCDay();
    if (!c.months.has(m)) continue;
    const domOk = c.dom ? c.dom.has(d) : true, dowOk = c.dow ? c.dow.has(wd) : true;
    // Vixie cron: when both day fields are restricted, either one may match.
    if (c.dom && c.dow ? !(domOk || dowOk) : !(domOk && dowOk)) continue;
    for (const h of c.hours) {
      for (const mi of c.minutes) {
        const t = localToUtc({ y, m, d, h, mi, s: 0 }, tz);
        if (t > after) return t;
      }
    }
  }
  throw new Error("cron never fires");
}

/** The last time at or before `at` that matches (null if none in the past year). */
export function prevCron(c: Cron, at: number, tz: string): number | null {
  for (const span of [2, 35, 370]) {
    let t = nextCron(c, at - span * 86_400_000, tz);
    if (t > at) continue;
    for (let n = nextCron(c, t, tz); n <= at; n = nextCron(c, t, tz)) t = n;
    return t;
  }
  return null;
}

// ---------- scheduler ----------

const URLISH = /\b(?:https?|webcal|wss?):\/\/[^\s"'<>]+/gi;
const SECRETISH = /\b(?:bearer|token|key|password|secret)[=:\s]+[^\s"']+/gi;

/** Job errors go in the run log and the Settings screen: strip anything that could be a feed link or a key. */
export function redact(s: string): string {
  return s.replace(URLISH, "[link]").replace(SECRETISH, m => m.split(/[=:\s]/)[0] + " [hidden]").slice(0, 500);
}

const MIGRATIONS = [
  `CREATE TABLE jobs_runs (
     id INTEGER PRIMARY KEY,
     job TEXT NOT NULL,
     trigger TEXT NOT NULL,        -- schedule | catch-up | manual | after <job> | ...
     started_at INTEGER NOT NULL,
     ended_at INTEGER,
     ok INTEGER,                   -- 1 ok, 0 failed, NULL while running
     error TEXT                    -- redacted, at most 500 characters
   );
   CREATE INDEX jobs_runs_job ON jobs_runs (job, started_at)`,
];

function migrate(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS jobs_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  const row = db.query(`SELECT value FROM jobs_state WHERE key = 'schema_version'`).get() as { value: string } | null;
  for (let v = row ? Number(row.value) : 0; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]!);
      db.query(`INSERT INTO jobs_state (key, value) VALUES ('schema_version', $v)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run({ v: String(v + 1) });
    })();
  }
}

export type SchedulerOptions = {
  now?: () => number;
  log?: (m: string) => void;
  /** How often to look for due jobs. Default 1 s. */
  tickMs?: number;
  /** The zone jobs without their own follow. Default: the hub's. */
  zone?: () => string;
};

export class Scheduler {
  private jobs = new Map<string, Job>();
  private db: Database | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopping = new AbortController();
  private now: () => number;
  private zone: () => string;
  private log: (m: string) => void;
  private startedAt: number | null = null;

  constructor(private opts: SchedulerOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.zone = opts.zone ?? (() => hubTimeZone());
    this.log = opts.log ?? (m => console.log(m));
  }

  register(spec: JobSpec): void {
    if (!NAME.test(spec.name)) throw new Error(`bad job name "${spec.name}"`);
    if (this.jobs.has(spec.name)) throw new Error(`job "${spec.name}" is already registered`);
    if ([spec.every, spec.cron, spec.after].filter(Boolean).length !== 1) throw new Error(`job "${spec.name}": give exactly one of every, cron or after`);
    if (spec.after && !NAME.test(spec.after)) throw new Error(`job "${spec.name}": bad after "${spec.after}"`);
    if (spec.catchUp && !spec.cron) throw new Error(`job "${spec.name}": catchUp is for cron jobs`);
    const tz = spec.tz ?? this.zone();
    utcToLocal(0, tz); // throws on an unknown zone
    const job: Job = {
      spec, tz, follows: !spec.tz, everyMs: spec.every ? parseEvery(spec.every) : null, cron: spec.cron ? parseCron(spec.cron) : null,
      nextAt: Infinity, catchingUp: false, running: null, skipped: 0,
    };
    if (this.startedAt !== null) job.nextAt = this.firstRun(job);
    this.jobs.set(spec.name, job);
  }

  /** For tests. */
  unregister(name: string): void {
    this.jobs.delete(name);
  }

  has(name: string): boolean {
    return this.jobs.has(name);
  }

  /** Creates jobs_runs if needed and closes off runs a restart interrupted. Doesn't start timers. */
  attach(db: Database): void {
    if (this.db === db) return;
    this.db = db;
    migrate(db);
    const n = db.query(`UPDATE jobs_runs SET ended_at = $now, ok = 0, error = 'interrupted: the hub stopped during this run'
                        WHERE ended_at IS NULL`).run({ now: this.now() }).changes;
    if (n) this.log(`jobs: marked ${n} interrupted run(s)`);
  }

  /** Attaches to the database and starts looking for due jobs every tickMs. */
  start(db: Database): void {
    this.attach(db);
    if (this.startedAt !== null) return;
    this.syncZone();
    this.startedAt = this.now();
    for (const j of this.jobs.values()) j.nextAt = this.firstRun(j);
    this.timer = setInterval(() => this.tick(), this.opts.tickMs ?? 1000);
    (this.timer as { unref?: () => void }).unref?.();
  }

  /** Begins the clock without timers (tests call tick() themselves). */
  startManual(db: Database): void {
    this.attach(db);
    if (this.startedAt !== null) return;
    this.syncZone();
    this.startedAt = this.now();
    for (const j of this.jobs.values()) j.nextAt = this.firstRun(j);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.stopping.abort();
  }

  private firstRun(j: Job): number {
    const now = this.now();
    if (j.spec.after) return Infinity;
    if (j.cron) {
      if (j.spec.catchUp && this.db) {
        const prev = prevCron(j.cron, now, j.tz);
        const ok = this.db.query(`SELECT 1 FROM jobs_runs WHERE job = $job AND ok = 1 AND started_at >= $prev LIMIT 1`)
          .get({ job: j.spec.name, prev: prev ?? 0 });
        if (prev !== null && !ok) { j.catchingUp = true; return now + (j.spec.firstRunDelayMs ?? 10_000); }
      }
      return nextCron(j.cron, now, j.tz);
    }
    return now + (j.spec.firstRunDelayMs ?? 10_000);
  }

  /** Jobs without a fixed zone move with the hub. Books the next slot in the new zone so that a
      move neither runs a day's slot twice nor lets one pass unrun. */
  private syncZone(): void {
    const zone = this.zone();
    for (const j of this.jobs.values()) {
      if (!j.cron || !j.follows || j.tz === zone) continue;
      const was = j.tz;
      try { utcToLocal(0, zone); } catch { continue; }
      j.tz = zone;
      if (this.startedAt === null || j.catchingUp) continue;   // a pending catch-up is still right
      const now = this.now();
      if (j.spec.catchUp && this.db) {
        const prev = prevCron(j.cron, now, zone);
        // A run less than half a period before the slot is that slot as the old zone saw it.
        const since = prev === null ? 0 : prev - (nextCron(j.cron, prev, zone) - prev) / 2;
        const ran = prev === null || this.db.query(`SELECT 1 FROM jobs_runs WHERE job = $job AND ok = 1 AND started_at >= $since LIMIT 1`).get({ job: j.spec.name, since });
        if (!ran) { j.catchingUp = true; j.nextAt = now; this.log(`job ${j.spec.name}: time zone ${was} -> ${zone}: today's slot passed unrun, running now`); continue; }
      }
      let next = nextCron(j.cron, now, zone);
      const last = this.db?.query(`SELECT MAX(started_at) AS t FROM jobs_runs WHERE job = $job AND trigger IN ('schedule', 'catch-up')`).get({ job: j.spec.name }) as { t: number | null } | null;
      // Less than half a period after the last scheduled run is the same slot seen from the new zone.
      if (last?.t && next - last.t < (nextCron(j.cron, next, zone) - next) / 2) next = nextCron(j.cron, next, zone);
      j.nextAt = next;
      this.log(`job ${j.spec.name}: time zone ${was} -> ${zone}: next run ${new Date(next).toISOString()}`);
    }
  }

  private following(j: Job, from: number): number {
    if (j.spec.after) return Infinity;
    if (j.cron) return nextCron(j.cron, Math.max(from, this.now()), j.tz);
    return from + j.everyMs!;
  }

  /** Starts every job that is due and not already running. Returns the runs it started. */
  tick(): Promise<RunRow>[] {
    this.syncZone();
    const now = this.now();
    const started: Promise<RunRow>[] = [];
    for (const j of this.jobs.values()) {
      if (now < j.nextAt) continue;
      if (j.running) {
        // Never two at once: this slot is skipped, and the next one is booked.
        j.skipped++;
        j.nextAt = this.following(j, j.nextAt);
        if (j.nextAt <= now) j.nextAt = this.following(j, now);
        continue;
      }
      const due = j.nextAt;
      const trigger = j.catchingUp ? "catch-up" : "schedule";
      j.catchingUp = false;
      j.nextAt = this.following(j, due);
      if (j.nextAt <= now) j.nextAt = this.following(j, now); // the hub slept through slots: don't run a backlog
      started.push(this.launch(j, trigger));
    }
    return started;
  }

  /** Runs a job now unless it's already running (then returns null). */
  async runNow(name: string, trigger = "manual"): Promise<RunRow | null> {
    const j = this.jobs.get(name);
    if (!j) throw new Error(`no job "${name}"`);
    if (j.running) { j.skipped++; return null; }
    return this.launch(j, trigger);
  }

  private launch(j: Job, trigger: string): Promise<RunRow> {
    const db = this.db;
    if (!db) throw new Error("scheduler is not attached to a database");
    const startedAt = this.now();
    const id = Number(db.query(`INSERT INTO jobs_runs (job, trigger, started_at) VALUES ($job, $trigger, $startedAt)`)
      .run({ job: j.spec.name, trigger, startedAt }).lastInsertRowid);
    const ctl = new AbortController();
    const onStop = () => ctl.abort(new Error("hub stopping"));
    this.stopping.signal.addEventListener("abort", onStop, { once: true });
    const timeoutMs = j.spec.timeoutMs ?? 10 * 60_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ctl.abort(new Error("timed out"));
        reject(new Error(`timed out after ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
    });
    const log = (m: string) => this.log(`job ${j.spec.name}: ${m}`);
    const body = (async () => j.spec.run({ signal: ctl.signal, log, trigger }))();
    const p = Promise.race([body, timedOut]).then(
      () => ({ ok: 1, error: null as string | null }),
      (e: unknown) => ({ ok: 0, error: redact(e instanceof Error ? e.message : String(e)) }),
    ).then(async r => {
      clearTimeout(timer);
      this.stopping.signal.removeEventListener("abort", onStop);
      const endedAt = this.now();
      db.query(`UPDATE jobs_runs SET ended_at = $endedAt, ok = $ok, error = $error WHERE id = $id`).run({ endedAt, ok: r.ok, error: r.error, id });
      db.query(`DELETE FROM jobs_runs WHERE job = $job AND started_at < $cutoff`).run({ job: j.spec.name, cutoff: endedAt - 30 * 86_400_000 });
      if (!r.ok) log(`failed: ${r.error}`);
      // A run that timed out still holds the slot until its work actually stops, so two
      // copies never run at once; give it a minute after the abort, then let go.
      if (r.error?.startsWith("timed out")) await Promise.race([body.catch(() => {}), Bun.sleep(60_000)]);
      j.running = null;
      if (trigger === "schedule" || trigger === "catch-up") {
        for (const next of this.jobs.values()) {
          if (next.spec.after === j.spec.name) void this.runNow(next.spec.name, `after ${j.spec.name}`).catch(() => {});
        }
      }
      return db.query(`SELECT * FROM jobs_runs WHERE id = $id`).get({ id }) as RunRow;
    });
    j.running = p;
    return p;
  }

  runs(name: string, limit = 10): RunRow[] {
    if (!this.db) return [];
    return this.db.query(`SELECT * FROM jobs_runs WHERE job = $name ORDER BY started_at DESC, id DESC LIMIT $limit`).all({ name, limit }) as RunRow[];
  }

  /** What Settings › Schedules shows. */
  list() {
    this.syncZone();
    return [...this.jobs.values()].map(j => {
      const recent = this.runs(j.spec.name, 5);
      return {
        name: j.spec.name,
        description: j.spec.description ?? null,
        every: j.spec.every ?? null,
        cron: j.spec.cron ?? null,
        after: j.spec.after ?? null,
        tz: j.spec.cron ? j.tz : null,
        engine: j.spec.engine ?? "none",
        running: !!j.running,
        nextRunAt: Number.isFinite(j.nextAt) ? new Date(j.nextAt).toISOString() : null,
        skippedWhileRunning: j.skipped,
        lastRun: recent.find(r => r.ended_at !== null) ? toApi(recent.find(r => r.ended_at !== null)!) : null,
        recent: recent.map(toApi),
      };
    });
  }
}

function toApi(r: RunRow) {
  return {
    trigger: r.trigger,
    startedAt: new Date(r.started_at).toISOString(),
    endedAt: r.ended_at === null ? null : new Date(r.ended_at).toISOString(),
    seconds: r.ended_at === null ? null : Math.round((r.ended_at - r.started_at) / 100) / 10,
    ok: r.ok === null ? null : r.ok === 1,
    error: r.error,
  };
}

/** The hub's one scheduler. */
export const scheduler = new Scheduler();

export function registerJob(spec: JobSpec): void {
  scheduler.register(spec);
}

/** Starts the hub's scheduler (idempotent). Jobs registered later are scheduled as they arrive. */
export function startJobs(db: Database): void {
  scheduler.start(db);
}
