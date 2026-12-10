// The tile catalog (design/shared/tiles.md). Agents fill in data; they never write UI code.
// Each kind has a strict data shape; anything else is refused.

import { validDate, validTime } from "../core/ctx";
import { validThread } from "../threads";

export const TILE_KINDS = ["checklist", "progress", "reading", "countdown", "focus", "timer", "note", "list", "quick_ask", "chart"] as const;
export type TileKind = (typeof TILE_KINDS)[number];

type D = Record<string, unknown>;
const isStr = (v: unknown, max: number, min = 1): v is string => typeof v === "string" && v.trim().length >= min && v.length <= max && !/[\u0000-\u0008\u000b-\u001f\u007f]/.test(v);
const isNum = (v: unknown, lo = 0, hi = 1e9): v is number => typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;
const isInt = (v: unknown, lo = 0, hi = 1e9): v is number => isNum(v, lo, hi) && Number.isInteger(v);
const only = (d: D, keys: string[]) => Object.keys(d).every(k => keys.includes(k));
const opt = <T>(v: unknown, f: (x: unknown) => boolean) => v === undefined || f(v);

/** Returns an error code, or null when the data fits the kind. */
export function checkTileData(kind: string, data: unknown): string | null {
  if (!(TILE_KINDS as readonly string[]).includes(kind)) return "unknown_kind";
  if (!data || typeof data !== "object" || Array.isArray(data)) return "bad_data";
  const d = data as D;
  if (JSON.stringify(d).length > 3000) return "data_too_large";
  const bad = (what: string) => `bad_data: ${what}`;
  switch (kind as TileKind) {
    case "checklist": {
      if (!only(d, ["items"]) || !Array.isArray(d.items) || d.items.length < 1 || d.items.length > 8) return bad("items (1 to 8)");
      for (const i of d.items) {
        const it = i as D;
        if (!it || typeof it !== "object" || !only(it, ["text", "done"]) || !isStr(it.text, 120) || !opt(it.done, x => typeof x === "boolean")) return bad("item");
      }
      return null;
    }
    case "progress":
      return only(d, ["done", "total", "unit"]) && isNum(d.done) && isNum(d.total, 0.0001) && opt(d.unit, x => isStr(x, 30)) ? null : bad("done, total, unit");
    case "reading":
      return only(d, ["title", "range", "done", "total", "unit", "est_min_low", "est_min_high"]) && isStr(d.title, 120) && opt(d.range, x => isStr(x, 60))
        && opt(d.done, x => isNum(x)) && opt(d.total, x => isNum(x, 0.0001)) && opt(d.unit, x => isStr(x, 30))
        && opt(d.est_min_low, x => isInt(x, 0, 6000)) && opt(d.est_min_high, x => isInt(x, 0, 6000))
        && (d.est_min_low === undefined || d.est_min_high === undefined || (d.est_min_low as number) <= (d.est_min_high as number)) ? null : bad("title, range, done, total, estimate");
    case "countdown":
      return only(d, ["label", "at"]) && isStr(d.label, 80) && (isInt(d.at, 1, 4.2e12) || validDate(d.at)) ? null : bad("label, at (epoch ms or YYYY-MM-DD)");
    case "focus":
      return only(d, ["task", "from", "to", "task_id", "opens"]) && isStr(d.task, 120) && validTime(d.from) && validTime(d.to) && d.from < d.to
        && opt(d.task_id, x => isInt(x, 1)) && opt(d.opens, x => x === "study" || x === "timer") ? null : bad("task, from, to, opens");
    case "timer":
      return only(d, ["label", "mode", "seconds"]) && isStr(d.label, 80) && (d.mode === "up" || d.mode === "down")
        && opt(d.seconds, x => isInt(x, 1, 86_400)) && (d.mode === "up" || d.seconds !== undefined) ? null : bad("label, mode (up|down), seconds");
    case "note":
      return only(d, ["text"]) && isStr(d.text, 300) ? null : bad("text (up to 300 characters)");
    case "list": {
      if (!only(d, ["rows"]) || !Array.isArray(d.rows) || d.rows.length < 1 || d.rows.length > 6) return bad("rows (1 to 6)");
      for (const r of d.rows) { const row = r as D; if (!row || typeof row !== "object" || !only(row, ["label", "value"]) || !isStr(row.label, 60) || !isStr(row.value, 60, 0)) return bad("row"); }
      return null;
    }
    case "quick_ask":
      return only(d, ["label", "thread", "question"]) && isStr(d.label, 60) && typeof d.thread === "string" && validThread(d.thread) && isStr(d.question, 300) ? null : bad("label, thread, question");
    case "chart": {
      if (!only(d, ["style", "values", "labels", "unit"]) || (d.style !== "spark" && d.style !== "bars")) return bad("style (spark|bars), values");
      if (!Array.isArray(d.values) || d.values.length < 1 || d.values.length > 14 || !d.values.every(v => isNum(v, -1e9))) return bad("values (1 to 14 numbers)");
      if (d.labels !== undefined && (!Array.isArray(d.labels) || d.labels.length !== d.values.length || !d.labels.every(l => isStr(l, 12, 0)))) return bad("labels");
      return opt(d.unit, x => isStr(x, 30)) ? null : bad("unit");
    }
  }
}
