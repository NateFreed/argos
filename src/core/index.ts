// registerCore(app, db): the core data layer every screen and agent uses. One line in server.ts.
//   events (SSE), tasks, threads, app settings, whereabouts, engine_log + stats,
//   board, tiles, search, briefs.

import { initHubZone } from "../hubtz";
import type { Database } from "bun:sqlite";
import { hostsFromEnv, Router } from "../mail/http";
import { eventRoutes } from "../events";
import { boardRoutes } from "../board";
import { briefRoutes, registerBriefJobs, setBriefChat } from "../briefs";
import type { ChatJson } from "../calendar/llm";
import { scheduler, startJobs, type Scheduler } from "../jobs/index";
import { searchRoutes } from "../search";
import { registerTileJobs, tileRoutes } from "../tiles";
import { settingsRoutes } from "../settings";
import { whereaboutsRoutes } from "../settings/whereabouts";
import { statsRoutes, pruneEngineLog } from "../stats";
import { taskRoutes } from "../tasks";
import { threadRoutes } from "../threads";
import { setCtx, defaultTz } from "./ctx";
import { createCoreTables } from "./schema";

export type CoreOptions = {
  /** Register the scheduled jobs (briefs, tile expiry). Default true; false for dev copies. */
  jobs?: boolean;
  now?: () => number;
  tz?: string;
  log?: (m: string) => void;
  allowedHosts?: string[];
  /** The local model for briefs (tests pass a fake; null writes briefs from the script alone). */
  chat?: ChatJson | null;
  scheduler?: Scheduler;
};

export function registerCore(app: { handle: (req: Request) => Promise<Response> }, db: Database, opts: CoreOptions = {}): Router {
  const log = opts.log ?? console.log;
  createCoreTables(db);
  initHubZone(db, { now: opts.now, log });
  setCtx({ db, now: opts.now ?? Date.now, get tz() { return opts.tz ?? defaultTz(); }, fixedTz: opts.tz, log });
  const router = new Router(opts.allowedHosts ?? hostsFromEnv(), log);
  eventRoutes(router);
  taskRoutes(router);
  threadRoutes(router);
  settingsRoutes(router);
  whereaboutsRoutes(router);
  statsRoutes(router);
  searchRoutes(router);
  boardRoutes(router);
  tileRoutes(router);
  briefRoutes(router);
  setBriefChat(opts.chat);
  router.mount(app);
  pruneEngineLog();
  if (opts.jobs !== false) {
    const sched = opts.scheduler ?? scheduler;
    registerTileJobs(sched);
    registerBriefJobs(sched);
    if (sched === scheduler) startJobs(db);
  }
  return router;
}
