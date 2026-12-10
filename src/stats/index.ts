// engine_log: one row for each piece of work, local ("nuc") or Claude. The app's local-vs-Claude
// panel reads GET /api/stats/engines.

import type { Router } from "../mail/http";
import { fail, json } from "../mail/http";
import { cleanText, tryCtx } from "../core/ctx";

export type Engine = "nuc" | "claude";

/** Logs one row. Safe to call before the hub's core is set up, and never throws. */
export function logEngine(sector: string, engine: Engine, what: string): void {
  const c = tryCtx();
  if (!c) return;
  try {
    const sec = cleanText(sector, 32).toLowerCase() || "unknown";
    if (engine !== "nuc" && engine !== "claude") return;
    c.db.query("INSERT INTO engine_log (ts, sector, engine, what) VALUES ($ts, $sector, $engine, $what)")
      .run({ ts: c.now(), sector: sec, engine, what: cleanText(what, 200) });
  } catch (e) { c.log(`engine_log: ${(e as Error).message}`); }
}

export function engineStats(days: number) {
  const c = tryCtx();
  const empty = { days, since: 0, total: { nuc: 0, claude: 0 }, sectors: {} as Record<string, { nuc: number; claude: number }>, rows: [] as { sector: string; engine: string; count: number }[] };
  if (!c) return empty;
  const since = c.now() - days * 86_400_000;
  const rows = c.db.query("SELECT sector, engine, count(*) AS count FROM engine_log WHERE ts >= $since GROUP BY sector, engine ORDER BY sector, engine")
    .all({ since }) as { sector: string; engine: "nuc" | "claude"; count: number }[];
  const out = { ...empty, since, rows };
  for (const r of rows) {
    out.total[r.engine] += r.count;
    (out.sectors[r.sector] ??= { nuc: 0, claude: 0 })[r.engine] += r.count;
  }
  return out;
}

export function statsRoutes(router: Router): void {
  router.add("GET", "/api/stats/engines", (_req, { url }) => {
    const raw = url.searchParams.get("days");
    const days = raw === null ? 7 : Number(raw);
    if (!Number.isInteger(days) || days < 1 || days > 366) return fail(400, "bad_days");
    return json(engineStats(days));
  });
  // Old rows are not needed beyond a year.
}

export function pruneEngineLog(): void {
  const c = tryCtx();
  c?.db.query("DELETE FROM engine_log WHERE ts < $t").run({ t: c.now() - 400 * 86_400_000 });
}
