// The board: sectors hand each other work. An item is waiting on the owner when a sector needs an
// answer; that notifies them (through notify(): quiet hours and per-kind toggles apply).

import type { Router } from "../mail/http";
import { fail, json } from "../mail/http";
import { cleanText, getCtx } from "../core/ctx";
import { publish } from "../events";
import { notify, SECTORS, type NotifySector } from "../notify";
import { indexDoc } from "../search";

export const BOARD_STATUSES = ["new", "working", "blocked", "waiting_owner", "done"] as const;
export const BOARD_SECTORS = ["secretary", "study", "builder", "drop", "owner"] as const;

export type BoardComment = { id: number; item_id: number; author: string; text: string; created_at: number };
export type BoardItem = {
  id: number; from_sector: string; to_sector: string; title: string; body: string; status: string; project: string | null; agent?: string | null;
  created_at: number; updated_at: number; comments: BoardComment[];
};

const withComments = (rows: Omit<BoardItem, "comments">[]): BoardItem[] => {
  const c = getCtx();
  return rows.map(r => ({ ...r, comments: c.db.query("SELECT * FROM board_comments WHERE item_id = $id ORDER BY id LIMIT 200").all({ id: r.id }) as BoardComment[] }));
};

export function getItem(id: number): BoardItem | null {
  const r = getCtx().db.query("SELECT * FROM board_items WHERE id = $id").get({ id }) as Omit<BoardItem, "comments"> | null;
  return r ? withComments([r])[0]! : null;
}

function reindex(i: Omit<BoardItem, "comments">): void {
  const c = getCtx();
  const comments = (c.db.query("SELECT text FROM board_comments WHERE item_id = $id ORDER BY id").all({ id: i.id }) as { text: string }[]).map(x => x.text).join("\n");
  indexDoc("board", i.id, i.title, [i.body, comments].filter(Boolean).join("\n"), i.updated_at);
}

/** The sector that is waiting on the owner: the one the item is with, if it is one of the notify sectors. */
function waitingSector(i: { to_sector: string; from_sector: string }): NotifySector {
  const ids = SECTORS.map(s => s.id as string);
  return (ids.includes(i.to_sector) ? i.to_sector : ids.includes(i.from_sector) ? i.from_sector : "secretary") as NotifySector;
}

/** The link a "waiting on you" notification opens: the asking agent's thread for Builder, else the sector. */
export function waitingUrl(i: { to_sector: string; from_sector: string; project: string | null; agent?: string | null }): string {
  const sector = waitingSector(i);
  if (sector === "builder" && i.project) return `/#/builder/${encodeURIComponent(i.project)}${i.agent ? "/" + encodeURIComponent(i.agent) : ""}`;
  return `/#/${sector}`;
}

function tellOwner(i: Omit<BoardItem, "comments">): void {
  const c = getCtx();
  const sector = waitingSector(i);
  const label = SECTORS.find(s => s.id === sector)!.label;
  const url = waitingUrl(i);
  notify({ sector, kind: "agent-waiting", title: label, body: `${label} is waiting on you: ${i.title}`, url, dedupeKey: `board:${i.id}:waiting:${i.updated_at}` })
    .catch(e => c.log(`board: notify failed: ${(e as Error).message}`));
}

type Input = Record<string, unknown>;

function check(b: Input, create: boolean): Input | { error: string } {
  const out: Input = {};
  const allowed = ["from_sector", "to_sector", "title", "body", "status", "project", "agent"];
  for (const k of Object.keys(b)) if (!allowed.includes(k)) return { error: `unknown_field: ${k}` };
  for (const k of ["from_sector", "to_sector"]) if (k in b) {
    if (typeof b[k] !== "string" || !(BOARD_SECTORS as readonly string[]).includes(b[k] as string)) return { error: `bad_${k}` };
    out[k] = b[k];
  }
  if ("title" in b) { const t = typeof b.title === "string" ? cleanText(b.title, 200) : ""; if (!t) return { error: "title_required" }; out.title = t; }
  if ("body" in b) { if (typeof b.body !== "string") return { error: "bad_body" }; out.body = cleanText(b.body, 4000, true); }
  if ("status" in b) { if (typeof b.status !== "string" || !(BOARD_STATUSES as readonly string[]).includes(b.status)) return { error: "bad_status" }; out.status = b.status; }
  if ("project" in b) {
    if (b.project !== null && (typeof b.project !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/.test(b.project))) return { error: "bad_project" };
    out.project = b.project;
  }
  if ("agent" in b) {
    if (b.agent !== null && (typeof b.agent !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/.test(b.agent))) return { error: "bad_agent" };
    out.agent = b.agent;
  }
  if (create) {
    if (!out.title) return { error: "title_required" };
    if (!out.from_sector) return { error: "bad_from_sector" };
    if (!out.to_sector) return { error: "bad_to_sector" };
  }
  return out;
}

export function createItem(b: Input): BoardItem | { error: string } {
  const c = getCtx();
  const v = check(b, true);
  if ("error" in v) return v;
  const now = c.now();
  const row = c.db.query(`INSERT INTO board_items (from_sector, to_sector, title, body, status, project, agent, created_at, updated_at)
    VALUES ($from, $to, $title, $body, $status, $project, $agent, $now, $now) RETURNING *`)
    .get({ from: v.from_sector, to: v.to_sector, title: v.title, body: v.body ?? "", status: v.status ?? "new", project: v.project ?? null, agent: v.agent ?? null, now }) as Omit<BoardItem, "comments">;
  reindex(row);
  publish("board", row.id);
  if (row.status === "waiting_owner") tellOwner(row);
  return withComments([row])[0]!;
}

export function updateItem(id: number, b: Input): BoardItem | { error: string; status?: number } {
  const c = getCtx();
  const cur = getItem(id);
  if (!cur) return { error: "not_found", status: 404 };
  const v = check(b, false);
  if ("error" in v) return v;
  const keys = Object.keys(v);
  if (keys.length) {
    c.db.query(`UPDATE board_items SET ${keys.map(k => `${k} = $${k}`).join(", ")}, updated_at = $now WHERE id = $id`).run({ ...v, now: c.now(), id } as never);
  }
  const row = c.db.query("SELECT * FROM board_items WHERE id = $id").get({ id }) as Omit<BoardItem, "comments">;
  reindex(row);
  publish("board", id);
  if (v.status === "waiting_owner" && cur.status !== "waiting_owner") tellOwner(row);
  return withComments([row])[0]!;
}

export function addComment(id: number, author: unknown, text: unknown): BoardItem | { error: string; status?: number } {
  const c = getCtx();
  if (!getItem(id)) return { error: "not_found", status: 404 };
  const t = typeof text === "string" ? cleanText(text, 4000, true) : "";
  if (!t) return { error: "text_required" };
  const a = cleanText(author ?? "The owner", 60) || "The owner";
  c.db.query("INSERT INTO board_comments (item_id, author, text, created_at) VALUES ($id, $a, $t, $now)").run({ id, a, t, now: c.now() });
  c.db.query("UPDATE board_items SET updated_at = $now WHERE id = $id").run({ id, now: c.now() });
  reindex(c.db.query("SELECT * FROM board_items WHERE id = $id").get({ id }) as Omit<BoardItem, "comments">);
  publish("board", id);
  return getItem(id)!;
}

export function listBoard(f: { to?: string; status?: string; limit?: number }): BoardItem[] {
  const c = getCtx();
  const where: string[] = [], args: Record<string, string | number> = {};
  if (f.to) { where.push("to_sector = $to"); args.to = f.to; }
  if (f.status) { where.push("status = $status"); args.status = f.status; }
  args.limit = Math.min(f.limit ?? 200, 500);
  const rows = c.db.query(`SELECT * FROM board_items ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY
    CASE status WHEN 'waiting_owner' THEN 0 WHEN 'blocked' THEN 1 WHEN 'new' THEN 2 WHEN 'working' THEN 3 ELSE 4 END, updated_at DESC, id DESC LIMIT $limit`).all(args) as Omit<BoardItem, "comments">[];
  return withComments(rows);
}

export function boardRoutes(router: Router): void {
  const idOf = (s: string) => (/^\d{1,12}$/.test(s) ? Number(s) : null);
  router.add("GET", "/api/board", (_req, { url }) => {
    const to = url.searchParams.get("to") || undefined, status = url.searchParams.get("status") || undefined;
    if (to && !(BOARD_SECTORS as readonly string[]).includes(to)) return fail(400, "bad_to");
    if (status && !(BOARD_STATUSES as readonly string[]).includes(status)) return fail(400, "bad_status");
    return json({ items: listBoard({ to, status }) });
  });
  router.add("POST", "/api/board", (_req, { body }) => {
    const r = createItem(body);
    return "error" in r ? fail(400, r.error) : json(r, 201);
  });
  router.add("GET", "/api/board/:id", (_req, { params }) => {
    const id = idOf(params.id!);
    const i = id === null ? null : getItem(id);
    return i ? json(i) : fail(404, "not_found");
  });
  router.add("PATCH", "/api/board/:id", (_req, { params, body }) => {
    const id = idOf(params.id!);
    if (id === null) return fail(400, "bad_id");
    const r = updateItem(id, body);
    return "error" in r ? fail(r.status ?? 400, r.error) : json(r);
  });
  router.add("POST", "/api/board/:id/comments", (_req, { params, body }) => {
    const id = idOf(params.id!);
    if (id === null) return fail(400, "bad_id");
    const r = addComment(id, body.author, body.text);
    return "error" in r ? fail(r.status ?? 400, r.error) : json(r, 201);
  });
}
