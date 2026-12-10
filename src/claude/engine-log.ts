// One engine_log row per Claude run (V1-CONTRACT "Stats"), through core's logEngine (src/stats),
// which writes nothing until registerCore has run and never throws. The last few rows are also
// kept in memory so tests can see them without a database.

import { logEngine as coreLogEngine, type Engine } from "../stats";

export type EngineRow = { ts: number; sector: string; engine: Engine; what: string };

const recent: EngineRow[] = [];

export function logEngine(sector: string, engine: Engine, what: string): void {
  recent.push({ ts: Date.now(), sector, engine, what: what.slice(0, 200) });
  if (recent.length > 200) recent.shift();
  coreLogEngine(sector, engine, what);
}

/** For tests. */
export function recentEngineRows(): EngineRow[] {
  return recent.slice();
}
