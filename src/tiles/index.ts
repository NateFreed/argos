// Tiles agents (or the owner) add to Today, a course page, a project page or a sector page.
// Lifetimes: today (gone at midnight), until a date, permanent. An agent's tile is "proposed" until
// The owner keeps it. Every change is in ui_tiles_history so "Undo last change" works.

import type { Router } from "../mail/http";
import { fail, json } from "../mail/http";
import { cleanText, dateOf, getCtx, todayDate, validDate } from "../core/ctx";
import { publish } from "../events";
import { scheduler, type Scheduler } from "../jobs/index";
import { checkTileData } from "./catalog";

export { TILE_KINDS } from "./catalog";

export const LIFETIMES = ["today", "until", "permanent"] as const;
const PLACE = /^(today|course:[A-Za-z0-9][A-Za-z0-9 ._-]{0,23}|project:[A-Za-z0-9][A-Za-z0-9._-]{0,47}|sector:(secretary|study|builder|drop))$/;
const MAX_PER_PLACE = 30;

type Row = {
  id: number; place: string; kind: string; title: string; data: string; lifetime: string; until_date: string | null; added_by: string;
  proposed: number; created_at: number; removed_at: number | null; removed_reason: string | null; lifetime_at: number;
};
export type Tile = Omit<Row, "data" | "removed_reason" | "lifetime_at"> & { data: unknown; expires: string | null };

function expiryDate(r: Row, tz: string): string | null {
  if (r.lifetime === "today") return dateOf(r.lifetime_at, tz);      // gone once the date is later than this
  if (r.lifetime === "until") return r.until_date;
  return null;
}
const view = (r: Row, tz: string): Tile => {
  const { removed_reason: _a, lifetime_at: _b, data, ...rest } = r;
  return { ...rest, data: JSON.parse(data), expires: expiryDate(r, tz) };
};

/** Removes tiles whose time has passed (midnight in the hub zone). Returns how many. */
export function expireTiles(): number {
  const c = getCtx();
  const today = todayDate();
  const live = c.db.query("SELECT * FROM ui_tiles WHERE removed_at IS NULL AND lifetime != 'permanent'").all() as Row[];
  let n = 0;
  for (const r of live) {
    const e = expiryDate(r, c.tz);
    if (e !== null && e < today) {
      c.db.query("UPDATE ui_tiles SET removed_at = $t, removed_reason = 'expired' WHERE id = $id").run({ t: c.now(), id: r.id });
      n++;
    }
  }
  if (n) publish("tiles");
  return n;
}

export function listTiles(place?: string): Tile[] {
  const c = getCtx();
  expireTiles();
  const rows = c.db.query(`SELECT * FROM ui_tiles WHERE removed_at IS NULL ${place ? "AND place = $place" : ""} ORDER BY proposed DESC, id`).all(place ? { place } : {}) as Row[];
  return rows.map(r => view(r, c.tz));
}

function history(tileId: number, action: "add" | "keep" | "remove", before: Row | null): void {
  const c = getCtx();
  c.db.query("INSERT INTO ui_tiles_history (tile_id, action, before_json, at) VALUES ($id, $a, $b, $t)").run({ id: tileId, a: action, b: before ? JSON.stringify(before) : null, t: c.now() });
  c.db.query("DELETE FROM ui_tiles_history WHERE id NOT IN (SELECT id FROM ui_tiles_history ORDER BY id DESC LIMIT 200)").run();
}

function lifetimeOf(b: Record<string, unknown>, fallback?: { lifetime: string }): { lifetime: string; until_date: string | null } | { error: string } {
  const lifetime = b.lifetime ?? fallback?.lifetime ?? "today";
  if (typeof lifetime !== "string" || !(LIFETIMES as readonly string[]).includes(lifetime)) return { error: "bad_lifetime" };
  if (lifetime === "until") {
    if (!validDate(b.until_date)) return { error: "until_date_required" };
    if (b.until_date < todayDate()) return { error: "until_date_in_the_past" };
    return { lifetime, until_date: b.until_date };
  }
  if (b.until_date !== undefined && b.until_date !== null) return { error: "until_date_only_for_until" };
  return { lifetime, until_date: null };
}

export function createTile(b: Record<string, unknown>): Tile | { error: string } {
  const c = getCtx();
  for (const k of Object.keys(b)) if (!["place", "kind", "title", "data", "lifetime", "until_date", "added_by", "proposed"].includes(k)) return { error: `unknown_field: ${k}` };
  if (typeof b.place !== "string" || !PLACE.test(b.place)) return { error: "bad_place" };
  if (typeof b.kind !== "string") return { error: "unknown_kind" };
  const dataErr = checkTileData(b.kind, b.data);
  if (dataErr) return { error: dataErr };
  const title = typeof b.title === "string" ? cleanText(b.title, 80) : "";
  if (!title) return { error: "title_required" };
  const lt = lifetimeOf(b);
  if ("error" in lt) return lt;
  const addedBy = b.added_by === undefined ? "owner" : typeof b.added_by === "string" ? cleanText(b.added_by, 40) : "";
  if (!addedBy) return { error: "bad_added_by" };
  const proposed = b.proposed === undefined ? 0 : b.proposed === true || b.proposed === 1 ? 1 : b.proposed === false || b.proposed === 0 ? 0 : -1;
  if (proposed < 0) return { error: "bad_proposed" };
  const count = (c.db.query("SELECT count(*) AS n FROM ui_tiles WHERE place = $p AND removed_at IS NULL").get({ p: b.place }) as { n: number }).n;
  if (count >= MAX_PER_PLACE) return { error: "too_many_tiles_here" };
  const now = c.now();
  const row = c.db.query(`INSERT INTO ui_tiles (place, kind, title, data, lifetime, until_date, added_by, proposed, created_at, lifetime_at)
    VALUES ($place, $kind, $title, $data, $lifetime, $until, $by, $proposed, $now, $now) RETURNING *`)
    .get({ place: b.place, kind: b.kind, title, data: JSON.stringify(b.data), lifetime: lt.lifetime, until: lt.until_date, by: addedBy, proposed, now }) as Row;
  history(row.id, "add", null);
  publish("tiles", row.id);
  return view(row, c.tz);
}

const getRow = (id: number) => getCtx().db.query("SELECT * FROM ui_tiles WHERE id = $id AND removed_at IS NULL").get({ id }) as Row | null;

export function keepTile(id: number, b: Record<string, unknown>): Tile | { error: string; status?: number } {
  const c = getCtx();
  const cur = getRow(id);
  if (!cur) return { error: "not_found", status: 404 };
  const lt = lifetimeOf(b, { lifetime: cur.lifetime });
  if ("error" in lt) return lt;
  history(id, "keep", cur);
  c.db.query("UPDATE ui_tiles SET lifetime = $l, until_date = $u, proposed = 0, lifetime_at = $t WHERE id = $id").run({ l: lt.lifetime, u: lt.until_date, t: c.now(), id });
  publish("tiles", id);
  return view(getRow(id)!, c.tz);
}

export function removeTile(id: number): boolean {
  const c = getCtx();
  const cur = getRow(id);
  if (!cur) return false;
  history(id, "remove", cur);
  c.db.query("UPDATE ui_tiles SET removed_at = $t, removed_reason = 'removed' WHERE id = $id").run({ t: c.now(), id });
  publish("tiles", id);
  return true;
}

export function undoLastTileChange(): { action: string; tile: Tile } | null {
  const c = getCtx();
  const h = c.db.query("SELECT * FROM ui_tiles_history WHERE undone_at IS NULL ORDER BY id DESC LIMIT 1").get() as { id: number; tile_id: number; action: string; before_json: string | null } | null;
  if (!h) return null;
  c.db.transaction(() => {
    c.db.query("UPDATE ui_tiles_history SET undone_at = $t WHERE id = $id").run({ t: c.now(), id: h.id });
    if (h.action === "add") c.db.query("UPDATE ui_tiles SET removed_at = $t, removed_reason = 'undone' WHERE id = $id").run({ t: c.now(), id: h.tile_id });
    else {
      const b = JSON.parse(h.before_json!) as Row;
      c.db.query(`UPDATE ui_tiles SET lifetime = $l, until_date = $u, proposed = $p, lifetime_at = $la, removed_at = $ra, removed_reason = $rr WHERE id = $id`)
        .run({ l: b.lifetime, u: b.until_date, p: b.proposed, la: b.lifetime_at, ra: b.removed_at, rr: b.removed_reason, id: h.tile_id });
    }
  })();
  publish("tiles", h.tile_id);
  const row = c.db.query("SELECT * FROM ui_tiles WHERE id = $id").get({ id: h.tile_id }) as Row;
  return { action: h.action, tile: view(row, c.tz) };
}

export function tileRoutes(router: Router): void {
  const idOf = (s: string) => (/^\d{1,12}$/.test(s) ? Number(s) : null);
  router.add("GET", "/api/tiles", (_req, { url }) => {
    const place = url.searchParams.get("place") || undefined;
    if (place && !PLACE.test(place)) return fail(400, "bad_place");
    return json({ tiles: listTiles(place) });
  });
  router.add("POST", "/api/tiles", (_req, { body }) => {
    const r = createTile(body);
    return "error" in r ? fail(400, r.error) : json(r, 201);
  });
  router.add("POST", "/api/tiles/undo", () => {
    const r = undoLastTileChange();
    return r ? json({ ok: true, undone: r.action, tile: r.tile }) : fail(404, "nothing_to_undo");
  });
  router.add("POST", "/api/tiles/:id/keep", (_req, { params, body }) => {
    const id = idOf(params.id!);
    if (id === null) return fail(400, "bad_id");
    const r = keepTile(id, body);
    return "error" in r ? fail(r.status ?? 400, r.error) : json(r);
  });
  router.add("POST", "/api/tiles/:id/remove", (_req, { params }) => {
    const id = idOf(params.id!);
    if (id === null) return fail(400, "bad_id");
    return removeTile(id) ? json({ ok: true, id }) : fail(404, "not_found");
  });
}

/** Midnight in the hub zone: expired tiles drop. */
export function registerTileJobs(sched: Scheduler = scheduler): void {
  const c = getCtx();
  if (sched.has("core.tiles-expire")) return;
  sched.register({
    name: "core.tiles-expire", cron: "0 0 * * *", tz: c.fixedTz, engine: "none", catchUp: true, firstRunDelayMs: 30_000, timeoutMs: 60_000,
    description: "Drops tiles whose day has passed (just-today tiles at midnight)",
    run: async ({ log }) => { const n = expireTiles(); log(`${n} tile(s) expired`); },
  });
}
