// Study's view of the `tasks` table (owned by v1-core). Reads with SELECT * and writes only
// columns that exist, so it works before and after core's later columns (window_start,
// scheduled_start, ...) land.

import type { Database } from "bun:sqlite";
import { startOfLocalDay, parseDate } from "../calendar/tz";
import { publish } from "./hub";

export type Task = {
  id: number; title: string; note: string | null; due_date: string | null; due_time: string | null;
  priority: string | null; status: string; sector: string | null; source: string | null; course: string | null;
  kind: string | null; units_total: number | null; units_done: number | null; unit: string | null;
  est_min_low: number | null; est_min_high: number | null; updated_at: number | null;
  window_start?: string | number | null; window_end?: string | number | null; duration_min?: number | null;
  needs?: string | string[] | null; scheduled_start?: number | null; scheduled_end?: number | null; scheduled_by?: string | null;
};

export class TaskPort {
  private columns: Set<string> | null = null;
  constructor(readonly db: Database) {}

  cols(): Set<string> {
    if (!this.columns || this.columns.size === 0) {
      try { this.columns = new Set((this.db.query(`PRAGMA table_info(tasks)`).all() as { name: string }[]).map(c => c.name)); }
      catch { this.columns = new Set(); }
    }
    return this.columns;
  }
  available(): boolean { return this.cols().size > 0; }

  open(): Task[] {
    if (!this.available()) return [];
    return this.db.query(`SELECT * FROM tasks WHERE status = 'open' ORDER BY id`).all() as Task[];
  }
  get(id: number): Task | null {
    if (!this.available()) return null;
    return (this.db.query(`SELECT * FROM tasks WHERE id = $id`).get({ id }) as Task) ?? null;
  }
  /** Updates the given fields that exist as columns; returns which were written. */
  update(id: number, patch: Record<string, string | number | null>, now = Date.now()): string[] {
    const cols = this.cols();
    const keys = Object.keys(patch).filter(k => cols.has(k));
    if (!keys.length) return [];
    const set = keys.map(k => `${k} = $${k}`).concat(cols.has("updated_at") ? ["updated_at = $__now"] : []);
    this.db.query(`UPDATE tasks SET ${set.join(", ")} WHERE id = $__id`)
      .run({ ...Object.fromEntries(keys.map(k => [k, patch[k]!])), __id: id, ...(cols.has("updated_at") ? { __now: now } : {}) } as never);
    publish("tasks", id);
    return keys;
  }
  /** Changes that should trigger a replan: any open task's id and updated_at. */
  fingerprint(): string {
    if (!this.available()) return "no-tasks";
    const hasUpd = this.cols().has("updated_at");
    const rows = this.db.query(`SELECT id, ${hasUpd ? "updated_at" : "0"} AS u, status FROM tasks WHERE status = 'open'`).all() as { id: number; u: number }[];
    return rows.map(r => `${r.id}:${r.u}`).join(",");
  }
}

export const needsOf = (t: Task): string[] => {
  const n = t.needs;
  if (Array.isArray(n)) return n.map(String);
  if (typeof n !== "string" || !n.trim()) return [];
  try { const v = JSON.parse(n); if (Array.isArray(v)) return v.map(String); } catch { /* comma list */ }
  return n.split(/[,\s]+/).filter(Boolean);
};

/** A window bound as ms: a YYYY-MM-DD date (start or end of that local day) or an epoch/ISO instant. */
export function boundMs(v: string | number | null | undefined, which: "start" | "end", tz: string): number | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") return v;
  if (parseDate(v)) {
    const s = startOfLocalDay(v, tz);
    return which === "start" ? s : startOfLocalDay(addOneDay(v), tz);
  }
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}
function addOneDay(d: string): string {
  const p = parseDate(d)!;
  const t = new Date(Date.UTC(p.y, p.m - 1, p.d + 1));
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, "0")}-${String(t.getUTCDate()).padStart(2, "0")}`;
}

/** "Read Locke, Second Treatise ch. 5" -> "Locke, Second Treatise": the key pace is kept under. */
export function workKey(title: string): string {
  let t = title.trim();
  t = t.replace(/^(read|finish|reread|re-read|do|complete|write|work on|study|review)\s+/i, "");
  t = t.replace(/\s*\([^)]*\)\s*$/, "");
  t = t.replace(/[,:;]?\s*\b(chs?|chapters?|pp?|pages?|sections?|secs?|§|parts?|books?|problems?)\b\.?\s*[\dIVXivx][\d\s,–\-—&and.]*$/i, "");
  t = t.replace(/\s+#?\d+$/, "");
  t = t.replace(/[\s,:;–-]+$/, "").trim();
  return (t || title.trim()).slice(0, 80);
}
