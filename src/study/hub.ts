// Seams to the parts of the hub that other builders own (events, engine log, settings, board,
// whereabouts). Each one is looked up when used and degrades quietly when the part isn't there
// yet, so Study works on its own branch and after the merge without edits.

import type { Database } from "bun:sqlite";

type Bus = { publish?: (kind: string, id?: number | string | null) => void };
let bus: Bus | null | undefined;

/** Tells every open screen something changed (core's SSE bus). */
export async function loadBus(): Promise<void> {
  if (bus !== undefined) return;
  try {
    const path = "../events";
    bus = (await import(/* @vite-ignore */ path)) as Bus;
  } catch { bus = null; }
}
export function publish(kind: string, id: number | string | null = null): void {
  try { bus?.publish?.(kind, id); } catch { /* a screen missing an update is not worth a failure */ }
}

/** One engine_log row (core's stats table) when it exists. */
export function logEngine(db: Database, engine: "nuc" | "claude", what: string, sector = "study"): void {
  try { db.query(`INSERT INTO engine_log (ts, sector, engine, what) VALUES ($ts, $sector, $engine, $what)`).run({ ts: Date.now(), sector, engine, what: what.slice(0, 200) }); }
  catch { /* no engine_log yet */ }
}

/** plan_daily_cap_min from app settings (core), default 240. */
export function dailyCap(db: Database): number {
  for (const sql of [
    `SELECT json AS value FROM app_settings WHERE key = 'plan_daily_cap_min'`,
  ]) {
    try {
      const r = db.query(sql).get() as { value: string } | null;
      const n = Number(r ? JSON.parse(r.value) : NaN);
      if (Number.isFinite(n) && n >= 30 && n <= 720) return n;
    } catch { /* try the next shape */ }
  }
  return 240;
}

export type Whereabouts = { start: number; end: number; place: string; why: string | null };
export type WhereaboutsFn = (from: number, to: number) => Promise<Whereabouts[] | null>;

const selfPort = () => Number(process.env.HUB_PORT) || 11500;
async function selfFetch(path: string, init?: RequestInit): Promise<Response> {
  return fetch(`http://127.0.0.1:${selfPort()}${path}`, { ...init, signal: AbortSignal.timeout(5000) });
}

/** GET /api/whereabouts (core). Null when it isn't there: every place is then unknown. */
export const httpWhereabouts: WhereaboutsFn = async (from, to) => {
  try {
    const res = await selfFetch(`/api/whereabouts?from=${Math.floor(from)}&to=${Math.floor(to)}`);
    if (!res.ok) return null;
    const body = await res.json() as unknown;
    const list = Array.isArray(body) ? body : (body as { segments?: unknown })?.segments ?? (body as { slots?: unknown })?.slots ?? (body as { whereabouts?: unknown })?.whereabouts;
    if (!Array.isArray(list)) return null;
    const t = (v: unknown) => typeof v === "number" ? v : Date.parse(String(v));
    return list.flatMap((x: Record<string, unknown>) => {
      const start = t(x.start), end = t(x.end);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return [];
      return [{ start, end, place: String(x.place ?? "unknown").toLowerCase(), why: typeof x.why === "string" ? x.why : null }];
    });
  } catch { return null; }
};

export type AskFn = (q: { title: string; body: string; sector: string }) => Promise<string | null>;

/** A waiting_owner board item (core's board). Returns its id, or null when the board isn't there. */
export const boardAsk: AskFn = async q => {
  try {
    const res = await selfFetch(`/api/board`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from_sector: q.sector, to_sector: q.sector, title: q.title, body: q.body, status: "waiting_owner" }),
    });
    if (!res.ok) return null;
    const b = await res.json() as { id?: number };
    return b.id !== undefined ? String(b.id) : "ok";
  } catch { return null; }
};
