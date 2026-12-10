import type { Database } from "bun:sqlite";
import type { ChatJson } from "../../src/calendar/llm";
import type { Scheduler } from "../../src/jobs/index";
import { openDb } from "../../src/db";
import { registerCore } from "../../src/core/index";
import { setCtx } from "../../src/core/ctx";
import { setWakeHook } from "../../src/threads";
import { closeAllStreams } from "../../src/events";

// 2026-12-09 is a Wednesday; Chicago is UTC-6 in December.
export const at = (hhmm: string, day = 9) => Date.parse(`2026-12-${String(day).padStart(2, "0")}T${hhmm}:00-06:00`);

export type Harness = { db: Database; app: { handle: (r: Request) => Promise<Response> }; clock: { now: number }; call: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }> };

export function harness(opts: { jobs?: boolean; start?: number; chat?: ChatJson | null; scheduler?: Scheduler } = {}): Harness {
  const db = openDb(":memory:");
  const clock = { now: opts.start ?? at("12:00") };
  const app = { handle: async (_r: Request) => new Response("not found", { status: 404 }) };
  registerCore(app, db, { jobs: opts.jobs ?? false, now: () => clock.now, tz: "America/Chicago", log: () => {}, allowedHosts: [], chat: opts.chat === undefined ? null : opts.chat, scheduler: opts.scheduler });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.handle(new Request("http://127.0.0.1:11500" + path, {
      method, headers: method === "GET" ? {} : { "Content-Type": "application/json" }, body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
    }));
    const text = await res.text();
    let parsed: any = text;
    try { parsed = JSON.parse(text); } catch {}
    return { status: res.status, body: parsed };
  };
  return { db, app, clock, call };
}

export function cleanup(): void {
  setWakeHook(null);
  closeAllStreams();
  setCtx(null);
}
