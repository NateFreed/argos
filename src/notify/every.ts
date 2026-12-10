// Runs something every so often. Uses the hub's job runner (src/jobs, from the calendar step) when
// it's there, so these show up with the other scheduled jobs; otherwise a plain setInterval.

import type { Database } from "bun:sqlite";

export type Every = (name: string, ms: number, run: () => unknown, opts?: { description?: string; db?: Database }) => void;

const started = new Set<string>();

/** 60000 -> "1m": the job runner takes "30s", "15m", "2h" or "1d", at least 10 s. */
export function interval(ms: number): string {
  const s = Math.max(10, Math.round(ms / 1000));
  if (s % 3600 === 0) return `${s / 3600}h`;
  if (s % 60 === 0) return `${s / 60}m`;
  return `${s}s`;
}

export const every: Every = (name, ms, run, opts = {}) => {
  if (started.has(name)) return;
  started.add(name);
  const safe = async () => {
    try { await run(); } catch (e) { console.error(`${name}: ${(e as Error).message}`); }
  };
  void (async () => {
    let jobs: { registerJob?: (spec: unknown) => void; startJobs?: (db: Database) => void } | null = null;
    try {
      // A computed specifier: the module may not exist in this build, and that's fine.
      jobs = await import(new URL("../jobs/index.ts", import.meta.url).href);
    } catch {}
    if (typeof jobs?.registerJob === "function") {
      try {
        jobs.registerJob({ name, every: interval(ms), engine: "none", firstRunDelayMs: 5_000, timeoutMs: 60_000, description: opts.description, run: safe });
        // Idempotent; the calendar starts it too. Without it a job registered here would never run.
        if (opts.db && typeof jobs.startJobs === "function") jobs.startJobs(opts.db);
        return;
      } catch (e) {
        console.error(`${name}: job runner refused it (${(e as Error).message}); using a timer`);
      }
    }
    setInterval(safe, ms);
  })();
};
