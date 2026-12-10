import { describe, expect, test } from "bun:test";
import { openDb } from "../src/db";
import { nextCron, parseCron, parseEvery, prevCron, redact, Scheduler } from "../src/jobs/index";

const T0 = Date.parse("2027-01-04T16:00:00Z");

function setup() {
  const clock = { now: T0 };
  const logs: string[] = [];
  const s = new Scheduler({ now: () => clock.now, log: m => logs.push(m) });
  const db = openDb(":memory:");
  return { s, db, clock, logs };
}

describe("schedules", () => {
  test("intervals", () => {
    expect(parseEvery("15m")).toBe(900_000);
    expect(parseEvery("2h")).toBe(7_200_000);
    expect(() => parseEvery("5")).toThrow();
    expect(() => parseEvery("1s")).toThrow("at least 10s");
  });

  test("cron in a time zone, across DST", () => {
    const c = parseCron("0 7 * * mon-fri");
    // Friday 2027-03-12 after 7 am CST -> Monday 2027-03-15 7:00 CDT (12:00Z)
    expect(new Date(nextCron(c, Date.parse("2027-03-12T14:00:00Z"), "America/Chicago")).toISOString()).toBe("2027-03-15T12:00:00.000Z");
    expect(new Date(nextCron(parseCron("*/15 * * * *"), Date.parse("2027-01-04T16:07:00Z"), "UTC")).toISOString()).toBe("2027-01-04T16:15:00.000Z");
    expect(new Date(nextCron(parseCron("@daily"), T0, "America/Chicago")).toISOString()).toBe("2027-01-05T06:00:00.000Z");
    expect(() => parseCron("61 * * * *")).toThrow();
  });

  test("register checks its input", () => {
    const { s } = setup();
    const run = async () => {};
    expect(() => s.register({ name: "Bad Name", every: "15m", run })).toThrow();
    expect(() => s.register({ name: "both", every: "15m", cron: "* * * * *", run })).toThrow();
    expect(() => s.register({ name: "tz", cron: "0 7 * * *", tz: "Mars/Olympus", run })).toThrow();
    s.register({ name: "ok", every: "15m", run });
    expect(() => s.register({ name: "ok", every: "15m", run })).toThrow("already registered");
  });
});

describe("scheduler", () => {
  test("runs on schedule, never overlaps itself, and logs every run", async () => {
    const { s, db, clock } = setup();
    let release!: () => void;
    let starts = 0;
    s.register({
      name: "slow", every: "1m", firstRunDelayMs: 0, engine: "local",
      run: () => { starts++; return new Promise<void>(r => { release = r; }); },
    });
    s.startManual(db);
    const first = s.tick();
    expect(first).toHaveLength(1);
    clock.now += 60_000;
    expect(s.tick()).toHaveLength(0);            // still running: this slot is skipped
    clock.now += 60_000;
    expect(s.tick()).toHaveLength(0);
    expect(await s.runNow("slow")).toBeNull();   // a manual run can't overlap either
    expect(starts).toBe(1);
    release();
    const row = await first[0]!;
    expect(row.ok).toBe(1);
    clock.now += 60_000;
    expect(s.tick()).toHaveLength(1);            // free again: next slot runs
    release();
    const [job] = s.list();
    expect(job).toMatchObject({ name: "slow", every: "1m", engine: "local", skippedWhileRunning: 3 });
    await Bun.sleep(5);
    expect(s.runs("slow")).toHaveLength(2);
  });

  test("each run starts fresh and failures are logged with secrets removed", async () => {
    const { s, db } = setup();
    const seen: unknown[] = [];
    s.register({
      name: "fails", every: "15m",
      run: async ctx => { seen.push(ctx); throw new Error("GET https://school.example.edu/feed/SECRET123.ics failed; token=abc123"); },
    });
    s.attach(db);
    const a = await s.runNow("fails");
    const b = await s.runNow("fails");
    expect(seen[0]).not.toBe(seen[1]);
    expect(a!.ok).toBe(0);
    expect(a!.error).toBe("GET [link] failed; token [hidden]");
    expect(a!.error).not.toContain("SECRET123");
    expect(b!.ended_at).not.toBeNull();
    const [job] = s.list();
    expect(job!.lastRun).toMatchObject({ ok: false, trigger: "manual" });
  });

  test("a run that outlives its timeout is marked failed and aborted", async () => {
    const { s, db } = setup();
    let aborted = false;
    s.register({
      name: "hangs", every: "15m", timeoutMs: 20,
      run: ({ signal }) => new Promise<void>(r => signal.addEventListener("abort", () => { aborted = true; r(); })),
    });
    s.attach(db);
    const row = await s.runNow("hangs");
    expect(row!.ok).toBe(0);
    expect(row!.error).toContain("timed out");
    expect(aborted).toBe(true);
  });

  test("runs a restart interrupted are closed off", () => {
    const { s, db } = setup();
    s.attach(db);
    db.query("INSERT INTO jobs_runs (job, trigger, started_at) VALUES ('x', 'schedule', 1)").run();
    const s2 = new Scheduler({ now: () => T0, log: () => {} });
    s2.attach(db);
    const row = db.query("SELECT * FROM jobs_runs").get() as { ok: number; error: string };
    expect(row.ok).toBe(0);
    expect(row.error).toContain("interrupted");
  });

  test("a job can run right after another's scheduled runs, and knows its trigger", async () => {
    const { s, db, clock } = setup();
    const triggers: string[] = [];
    s.register({ name: "daily", cron: "30 5 * * *", tz: "America/Chicago", run: async ctx => { triggers.push(`daily:${ctx.trigger}`); } });
    s.register({ name: "follow", after: "daily", run: async ctx => { triggers.push(`follow:${ctx.trigger}`); } });
    s.startManual(db);
    expect(s.list().find(j => j.name === "follow")).toMatchObject({ after: "daily", nextRunAt: null });
    clock.now = Date.parse("2027-01-05T11:30:00Z"); // 5:30 am CST
    await Promise.all(s.tick());
    await Bun.sleep(5);
    expect(triggers).toEqual(["daily:schedule", "follow:after daily"]);
    await s.runNow("daily", "refresh: mail");      // an on-demand run doesn't drag the follower along
    await Bun.sleep(5);
    expect(triggers).toEqual(["daily:schedule", "follow:after daily", "daily:refresh: mail"]);
    expect(s.runs("daily").map(r => r.trigger)).toEqual(["refresh: mail", "schedule"]);
  });

  test("a cron job with catchUp runs once after start-up when it missed its slot", async () => {
    const { s, db, clock } = setup();
    let runs = 0;
    s.register({ name: "daily", cron: "30 5 * * *", tz: "America/Chicago", catchUp: true, firstRunDelayMs: 1000, run: async () => { runs++; } });
    clock.now = Date.parse("2027-01-05T18:00:00Z"); // noon: today's 5:30 slot passed with the hub down
    s.startManual(db);
    clock.now += 1000;
    const started = s.tick();
    expect(started).toHaveLength(1);
    expect((await started[0]!).trigger).toBe("catch-up");
    expect(new Date(s.list()[0]!.nextRunAt!).toISOString()).toBe("2027-01-06T11:30:00.000Z");
    // A second start the same day finds today's successful run and waits for tomorrow.
    const s2 = new Scheduler({ now: () => clock.now, log: () => {} });
    s2.register({ name: "daily", cron: "30 5 * * *", tz: "America/Chicago", catchUp: true, run: async () => { runs++; } });
    s2.startManual(db);
    expect(new Date(s2.list()[0]!.nextRunAt!).toISOString()).toBe("2027-01-06T11:30:00.000Z");
    expect(runs).toBe(1);
    expect(new Date(prevCron(parseCron("30 5 * * *"), clock.now, "America/Chicago")!).toISOString()).toBe("2027-01-05T11:30:00.000Z");
    expect(() => s.register({ name: "bad", every: "1h", catchUp: true, run: async () => {} })).toThrow("catchUp is for cron");
    expect(() => s.register({ name: "bad2", after: "daily", every: "1h", run: async () => {} })).toThrow("exactly one");
  });

  test("redact", () => {
    expect(redact("webcal://a.b/c?d=e and Bearer sk-123")).toBe("[link] and Bearer [hidden]");
  });
});
