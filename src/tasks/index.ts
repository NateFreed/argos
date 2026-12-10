// The owner's to-do list. `add_task` by voice lands here, and so do the planner's flexible tasks
// ("sometime in the next 2 weeks"): a window, a duration, what the task needs (home, car, ...)
// and, once the planner places it, the time it chose.

import type { Router } from "../mail/http";
import { fail, json } from "../mail/http";
import { cleanText, getCtx, todayDate, validDate, validTime } from "../core/ctx";
import { publish } from "../events";
import { indexDoc, unindexDoc } from "../search";

export const NEEDS = ["home", "out", "campus", "car", "computer", "quiet", "daylight"] as const;
export const PRIORITIES = ["urgent", "week", "whenever"] as const;
export const STATUSES = ["open", "done", "later"] as const;
export const TASK_SECTORS = ["secretary", "study", "builder"] as const;
export const TASK_SOURCES = ["owner", "voice", "mail", "calendar", "agent"] as const;

export type Task = {
  id: number; title: string; note: string | null; due_date: string | null; due_time: string | null;
  priority: string; status: string; later_until: string | null; sector: string; source: string; source_ref: string | null;
  course: string | null; kind: string | null; units_total: number | null; units_done: number | null; unit: string | null;
  est_min_low: number | null; est_min_high: number | null; created_at: number; updated_at: number; done_at: number | null;
  engine: string | null; window_start: string | null; window_end: string | null; duration_min: number | null;
  needs: string[]; scheduled_start: number | null; scheduled_end: number | null; scheduled_by: string | null;
};

type Row = Omit<Task, "needs"> & { needs: string };
const view = (r: Row): Task => ({ ...r, needs: JSON.parse(r.needs) as string[] });

type Spec = { kind: "str"; max: number; multiline?: boolean } | { kind: "date" } | { kind: "time" } | { kind: "enum"; of: readonly string[] } | { kind: "int"; lo: number; hi: number };
const FIELDS: Record<string, Spec> = {
  title: { kind: "str", max: 200 }, note: { kind: "str", max: 2000, multiline: true },
  due_date: { kind: "date" }, due_time: { kind: "time" },
  priority: { kind: "enum", of: PRIORITIES }, status: { kind: "enum", of: STATUSES }, later_until: { kind: "date" },
  sector: { kind: "enum", of: TASK_SECTORS }, source: { kind: "enum", of: TASK_SOURCES }, source_ref: { kind: "str", max: 200 },
  course: { kind: "str", max: 40 }, kind: { kind: "str", max: 40 }, unit: { kind: "str", max: 30 },
  units_total: { kind: "int", lo: 0, hi: 1_000_000 }, units_done: { kind: "int", lo: 0, hi: 1_000_000 },
  est_min_low: { kind: "int", lo: 0, hi: 6000 }, est_min_high: { kind: "int", lo: 0, hi: 6000 },
  engine: { kind: "enum", of: ["nuc", "claude"] },
  window_start: { kind: "date" }, window_end: { kind: "date" }, duration_min: { kind: "int", lo: 1, hi: 1440 },
};
const NULLABLE_OK = (k: string) => k !== "title" && k !== "priority" && k !== "status" && k !== "sector" && k !== "source";

type Values = Record<string, unknown>;

/** Checks the fields of a create (full) or update (partial). Returns the columns to write. */
export function parseTask(b: Record<string, unknown>, partial: boolean, cur?: Task): Values | { error: string } {
  const out: Values = {};
  const allowed = new Set([...Object.keys(FIELDS), "needs", "scheduled_start", "scheduled_end", "scheduled_by"]);
  for (const k of Object.keys(b)) if (!allowed.has(k)) {
    if (["id", "created_at", "updated_at", "done_at"].includes(k)) continue; // echoed back by a client: ignored
    return { error: `unknown_field: ${k}` };
  }
  for (const [k, spec] of Object.entries(FIELDS)) {
    if (!(k in b)) continue;
    const v = b[k];
    if (v === null) { if (!NULLABLE_OK(k)) return { error: `bad_${k}` }; out[k] = null; continue; }
    switch (spec.kind) {
      case "str": { if (typeof v !== "string") return { error: `bad_${k}` }; const t = cleanText(v, spec.max, spec.multiline); if (k === "title" && !t) return { error: partial ? "bad_title" : "title_required" }; out[k] = t || null; break; }
      case "date": if (!validDate(v)) return { error: `bad_${k}` }; out[k] = v; break;
      case "time": if (!validTime(v)) return { error: `bad_${k}` }; out[k] = v; break;
      case "enum": if (typeof v !== "string" || !spec.of.includes(v)) return { error: `bad_${k}` }; out[k] = v; break;
      case "int": if (typeof v !== "number" || !Number.isInteger(v) || v < spec.lo || v > spec.hi) return { error: `bad_${k}` }; out[k] = v; break;
    }
  }
  if (!partial && !out.title) return { error: "title_required" };
  if ("needs" in b) {
    const n = b.needs;
    if (n === null) out.needs = "[]";
    else {
      if (!Array.isArray(n) || n.length > NEEDS.length) return { error: "bad_needs" };
      for (const t of n) if (typeof t !== "string" || !(NEEDS as readonly string[]).includes(t)) return { error: `unknown_need: ${String(t).slice(0, 30)}` };
      out.needs = JSON.stringify([...new Set(n as string[])]);
    }
  }
  const merged = (k: string) => (k in out ? out[k] : cur ? (cur as unknown as Values)[k] : null);
  // A window needs both ends; one given alone is copied to the other.
  if ("window_start" in out || "window_end" in out) {
    const s = merged("window_start") as string | null, e = merged("window_end") as string | null;
    if ((s === null) !== (e === null)) { if (s === null) out.window_start = e; else out.window_end = s; }
    if ((merged("window_start") as string | null) !== null && (merged("window_start") as string) > (merged("window_end") as string)) return { error: "window_backwards" };
  }
  const lo = merged("est_min_low") as number | null, hi = merged("est_min_high") as number | null;
  if (lo !== null && hi !== null && lo > hi) return { error: "estimate_backwards" };
  const ut = merged("units_total") as number | null, ud = merged("units_done") as number | null;
  if (ut !== null && ud !== null && ud > ut) return { error: "units_done_over_total" };
  if ("scheduled_start" in b || "scheduled_end" in b || "scheduled_by" in b) {
    const s = "scheduled_start" in b ? b.scheduled_start : merged("scheduled_start");
    const e = "scheduled_end" in b ? b.scheduled_end : merged("scheduled_end");
    if (s === null && e === null && !("scheduled_by" in b && b.scheduled_by !== null)) {
      out.scheduled_start = null; out.scheduled_end = null; out.scheduled_by = null;
    } else {
      const ok = (x: unknown) => typeof x === "number" && Number.isInteger(x) && x > 0 && x < 4.2e12;
      if (!ok(s) || !ok(e) || (e as number) <= (s as number)) return { error: "bad_schedule" };
      const by = "scheduled_by" in b ? b.scheduled_by : "owner"; // the owner moving it sets 'owner'; the planner says so
      if (by !== "planner" && by !== "owner") return { error: "bad_scheduled_by" };
      out.scheduled_start = s; out.scheduled_end = e; out.scheduled_by = by;
    }
  }
  return out;
}

const COLS = ["title", "note", "due_date", "due_time", "priority", "status", "later_until", "sector", "source", "source_ref", "course", "kind", "units_total", "units_done", "unit",
  "est_min_low", "est_min_high", "engine", "window_start", "window_end", "duration_min", "needs", "scheduled_start", "scheduled_end", "scheduled_by"];

function reindex(t: Task): void {
  indexDoc("task", t.id, t.title, [t.note, t.course, t.kind].filter(Boolean).join(" "), t.updated_at);
}

function recordHistory(taskId: number, action: "create" | "update" | "delete", before: Task | null): void {
  const c = getCtx();
  c.db.query("INSERT INTO tasks_history (task_id, action, before_json, at) VALUES ($id, $a, $b, $t)").run({ id: taskId, a: action, b: before ? JSON.stringify(before) : null, t: c.now() });
  c.db.query("DELETE FROM tasks_history WHERE task_id = $id AND id NOT IN (SELECT id FROM tasks_history WHERE task_id = $id ORDER BY id DESC LIMIT 50)").run({ id: taskId });
}

export function getTask(id: number): Task | null {
  const r = getCtx().db.query("SELECT * FROM tasks WHERE id = $id").get({ id }) as Row | null;
  return r ? view(r) : null;
}

export function createTask(input: Record<string, unknown>): Task | { error: string } {
  const c = getCtx();
  const v = parseTask(input, false);
  if ("error" in v) return v;
  const now = c.now();
  const row: Values = { priority: "week", status: "open", sector: "secretary", source: "owner", needs: "[]", ...v };
  if (row.status === "done") row.done_at = now;
  const cols = [...COLS.filter(k => k in row), ...(row.done_at ? ["done_at"] : [])];
  const id = (c.db.query(`INSERT INTO tasks (${cols.join(",")}, created_at, updated_at) VALUES (${cols.map(k => "$" + k).join(",")}, $now, $now) RETURNING id`)
    .get({ ...Object.fromEntries(cols.map(k => [k, row[k]])), now }) as { id: number }).id;
  recordHistory(id, "create", null);
  const t = getTask(id)!;
  reindex(t);
  publish("tasks", id);
  return t;
}

export function updateTask(id: number, input: Record<string, unknown>, action: "update" = "update"): Task | { error: string; status?: number } {
  const c = getCtx();
  const cur = getTask(id);
  if (!cur) return { error: "not_found", status: 404 };
  const v = parseTask(input, true, cur);
  if ("error" in v) return v;
  const now = c.now();
  const sets = Object.keys(v);
  if (v.status === "done" && cur.status !== "done") { sets.push("done_at"); v.done_at = now; }
  if (v.status && v.status !== "done" && cur.status === "done") { sets.push("done_at"); v.done_at = null; }
  if (v.status === "open") { sets.push("later_until"); v.later_until = null; }
  const uniq = [...new Set(sets)];
  if (uniq.length) {
    c.db.query(`UPDATE tasks SET ${uniq.map(k => `${k} = $${k}`).join(", ")}, updated_at = $now WHERE id = $id`)
      .run({ ...Object.fromEntries(uniq.map(k => [k, v[k]])), now, id });
    recordHistory(id, action, cur);
  }
  const t = getTask(id)!;
  reindex(t);
  publish("tasks", id);
  return t;
}

export function deleteTask(id: number): boolean {
  const c = getCtx();
  const cur = getTask(id);
  if (!cur) return false;
  recordHistory(id, "delete", cur);
  c.db.query("DELETE FROM tasks WHERE id = $id").run({ id });
  unindexDoc("task", id);
  publish("tasks", id);
  return true;
}

export function undoTask(id: number): Task | { deleted: true } | null {
  const c = getCtx();
  const h = c.db.query("SELECT id, action, before_json FROM tasks_history WHERE task_id = $id ORDER BY id DESC LIMIT 1").get({ id }) as { id: number; action: string; before_json: string | null } | null;
  if (!h) return null;
  const before = h.before_json ? (JSON.parse(h.before_json) as Task) : null;
  c.db.transaction(() => {
    c.db.query("DELETE FROM tasks_history WHERE id = $h").run({ h: h.id });
    if (h.action === "create") c.db.query("DELETE FROM tasks WHERE id = $id").run({ id });
    else if (before) {
      const row = { ...before, needs: JSON.stringify(before.needs), updated_at: c.now() } as unknown as Values;
      const cols = Object.keys(row).filter(k => k !== "id");
      if (h.action === "delete") c.db.query(`INSERT INTO tasks (id, ${cols.join(",")}) VALUES ($id, ${cols.map(k => "$" + k).join(",")})`).run({ id, ...row } as never);
      else c.db.query(`UPDATE tasks SET ${cols.map(k => `${k} = $${k}`).join(", ")} WHERE id = $id`).run({ id, ...row } as never);
    }
  })();
  publish("tasks", id);
  const t = getTask(id);
  if (!t) { unindexDoc("task", id); return { deleted: true }; }
  reindex(t);
  return t;
}

export type TaskFilter = { status?: string; sector?: string; dueBefore?: string; flexible?: boolean; limit?: number };

export function listTasks(f: TaskFilter): Task[] {
  const c = getCtx();
  // "Later" tasks come back to Open on their day.
  const today = todayDate();
  c.db.query("UPDATE tasks SET status = 'open', later_until = NULL, updated_at = $t WHERE status = 'later' AND later_until IS NOT NULL AND later_until <= $d").run({ t: c.now(), d: today });
  const where: string[] = [], args: Record<string, string | number> = {};
  if (f.status && f.status !== "all") { where.push("status = $status"); args.status = f.status; }
  if (f.sector) { where.push("sector = $sector"); args.sector = f.sector; }
  if (f.dueBefore) { where.push("due_date IS NOT NULL AND due_date <= $dueBefore"); args.dueBefore = f.dueBefore; }
  if (f.flexible) where.push("(window_start IS NOT NULL OR window_end IS NOT NULL) AND due_time IS NULL");
  args.limit = Math.min(Math.max(f.limit ?? 200, 1), 500);
  const order = f.status === "done" ? "done_at DESC, id DESC"
    : "CASE priority WHEN 'urgent' THEN 0 WHEN 'week' THEN 1 ELSE 2 END, due_date IS NULL, due_date, due_time IS NULL, due_time, id";
  return (c.db.query(`SELECT * FROM tasks ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY ${order} LIMIT $limit`).all(args) as Row[]).map(view);
}

export function taskRoutes(router: Router): void {
  const idOf = (s: string) => (/^\d{1,12}$/.test(s) ? Number(s) : null);
  router.add("GET", "/api/tasks", (_req, { url }) => {
    const q = url.searchParams;
    const status = q.get("status") ?? "open";
    if (status !== "all" && !(STATUSES as readonly string[]).includes(status)) return fail(400, "bad_status");
    const sector = q.get("sector") || undefined;
    if (sector && !(TASK_SECTORS as readonly string[]).includes(sector)) return fail(400, "bad_sector");
    const dueBefore = q.get("due_before") || undefined;
    if (dueBefore && !validDate(dueBefore)) return fail(400, "bad_due_before");
    const limit = q.has("limit") ? Number(q.get("limit")) : 200;
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) return fail(400, "bad_limit");
    const fx = q.get("flexible");
    if (fx !== null && fx !== "1" && fx !== "0" && fx !== "true" && fx !== "false") return fail(400, "bad_flexible");
    return json({ tasks: listTasks({ status, sector, dueBefore, limit, flexible: fx === "1" || fx === "true" }) });
  });
  router.add("POST", "/api/tasks", (_req, { body }) => {
    const r = createTask(body);
    return "error" in r ? fail(400, r.error) : json(r, 201);
  });
  router.add("PATCH", "/api/tasks/:id", (_req, { params, body }) => {
    const id = idOf(params.id!);
    if (id === null) return fail(400, "bad_id");
    const r = updateTask(id, body);
    return "error" in r ? fail(r.status ?? 400, r.error) : json(r);
  });
  router.add("POST", "/api/tasks/:id/done", (_req, { params }) => {
    const id = idOf(params.id!);
    if (id === null) return fail(400, "bad_id");
    const r = updateTask(id, { status: "done" });
    return "error" in r ? fail(r.status ?? 400, r.error) : json(r);
  });
  router.add("POST", "/api/tasks/:id/undo", (_req, { params }) => {
    const id = idOf(params.id!);
    if (id === null) return fail(400, "bad_id");
    const r = undoTask(id);
    return r === null ? fail(404, "nothing_to_undo") : json("deleted" in r ? { ok: true, deleted: true, id } : r);
  });
  router.add("DELETE", "/api/tasks/:id", (_req, { params }) => {
    const id = idOf(params.id!);
    if (id === null) return fail(400, "bad_id");
    return deleteTask(id) ? json({ ok: true, id }) : fail(404, "not_found");
  });
}
