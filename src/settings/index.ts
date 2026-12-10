// GET/PATCH /api/settings/app: the app's own settings (the notification and calendar settings
// have their own routes). Stored as one JSON value per key in app_settings.

import type { Router } from "../mail/http";
import { fail, json } from "../mail/http";
import { cleanText, getCtx, tryCtx, validTime } from "../core/ctx";
import { publish } from "../events";
import { hubTimeZone, setZoneMode, zoneStatus } from "../hubtz";
import { setOwnerStore } from "../owner";

export type Place = { id: string; name: string };
export type WeekRule = { days: number[]; start: string; end: string; place: string };
export type AppSettings = {
  /** The owner's name ("" until the first-run setup or HUB_OWNER_NAME gives one). */
  user_name: string;
  /** A few sentences about the owner for the agents and mail triage (optional). */
  user_about: string;
  /** False until the owner has a name: the app shows the first-run setup screen. */
  setup_done: boolean;
  box_name: string;
  sectors: { id: string; name: string; enabled: boolean }[];
  claude_paused: boolean;
  plan_daily_cap_min: number;
  places: Place[];
  typical_week: WeekRule[];
  /** The hub's zone right now (what the screens format times in). */
  time_zone: string;
  /** "auto" (follows the device in use) or a fixed IANA zone. */
  time_zone_mode: string;
};

const ID = /^[a-z][a-z0-9_-]{0,23}$/;

export function defaults(env: Record<string, string | undefined> = process.env): AppSettings {
  return {
    user_name: cleanText(env.HUB_OWNER_NAME || "", 40) || "",
    user_about: cleanText(env.HUB_OWNER_ABOUT || "", 2000, true) || "",
    setup_done: false,
    box_name: cleanText(env.HUB_BOX_NAME || "Argos", 30) || "Argos",
    sectors: [
      { id: "secretary", name: "Secretary", enabled: true },
      { id: "study", name: "Study", enabled: true },
      { id: "builder", name: "Builder", enabled: true },
    ],
    claude_paused: false,
    plan_daily_cap_min: 240,
    places: [{ id: "home", name: "Home" }, { id: "campus", name: "Work or school" }, { id: "out", name: "Out in town" }],
    typical_week: [],
    time_zone: hubTimeZone(env),
    time_zone_mode: "auto",
  };
}

const KEYS = ["user_name", "user_about", "sectors", "claude_paused", "plan_daily_cap_min", "places", "typical_week"] as const;

export function getAppSettings(): AppSettings {
  const c = getCtx();
  const out = defaults();
  const rows = c.db.query("SELECT key, json FROM app_settings").all() as { key: string; json: string }[];
  for (const r of rows) {
    if (!(KEYS as readonly string[]).includes(r.key)) continue;
    try {
      const v = JSON.parse(r.json);
      if (r.key === "sectors") {
        out.sectors = out.sectors.map(s => ({ ...s, ...((v as AppSettings["sectors"]).find(x => x.id === s.id) ?? {}) }));
      } else (out as Record<string, unknown>)[r.key] = v;
    } catch { /* keep the default */ }
  }
  out.setup_done = !!out.user_name;
  out.time_zone = hubTimeZone();
  out.time_zone_mode = zoneStatus().mode;
  return out;
}

/** True when the lead runs are switched off. */
export function claudePaused(): boolean {
  return tryCtx() ? getAppSettings().claude_paused : false;
}

function int(v: unknown, lo: number, hi: number): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi ? v : null;
}

export function validatePlaces(v: unknown): Place[] | string {
  if (!Array.isArray(v) || v.length < 1 || v.length > 12) return "bad_places";
  const out: Place[] = [];
  for (const p of v) {
    if (!p || typeof p !== "object") return "bad_places";
    const { id, name } = p as { id?: unknown; name?: unknown };
    if (typeof id !== "string" || !ID.test(id) || id === "unknown" || out.some(o => o.id === id)) return "bad_place_id";
    const n = cleanText(name, 30);
    if (!n) return "bad_place_name";
    out.push({ id, name: n });
  }
  return out;
}

export function validateWeek(v: unknown, places: Place[]): WeekRule[] | string {
  if (!Array.isArray(v) || v.length > 40) return "bad_typical_week";
  const out: WeekRule[] = [];
  for (const r of v) {
    if (!r || typeof r !== "object") return "bad_rule";
    const { days, start, end, place } = r as Record<string, unknown>;
    if (!Array.isArray(days) || days.length < 1 || days.length > 7 || days.some(d => int(d, 0, 6) === null)) return "bad_rule_days";
    if (!validTime(start) || !validTime(end) || start >= end) return "bad_rule_time";
    if (typeof place !== "string" || !places.some(p => p.id === place)) return "bad_rule_place";
    out.push({ days: [...new Set(days as number[])].sort(), start, end, place });
  }
  return out;
}

export function patchAppSettings(b: Record<string, unknown>): AppSettings | { error: string } {
  const c = getCtx();
  const cur = getAppSettings();
  const next: Partial<Record<(typeof KEYS)[number], unknown>> = {};
  for (const [k, v] of Object.entries(b)) {
    switch (k) {
      case "user_name": { const n = cleanText(v, 40); if (!n) return { error: "bad_user_name" }; next.user_name = n; break; }
      case "user_about": { if (typeof v !== "string" || v.length > 4000) return { error: "bad_user_about" }; next.user_about = cleanText(v, 2000, true) || ""; break; }
      case "setup_done": break; // derived from user_name
      case "box_name": if (v !== cur.box_name) return { error: "read_only: box_name (set HUB_BOX_NAME)" }; break;
      case "claude_paused": if (typeof v !== "boolean") return { error: "bad_claude_paused" }; next.claude_paused = v; break;
      case "claude_daily_runs": break;   // the daily run cap is gone; a page from before may still send it
      case "plan_daily_cap_min": { const n = int(v, 0, 1440); if (n === null) return { error: "bad_plan_daily_cap_min" }; next.plan_daily_cap_min = n; break; }
      case "sectors": {
        if (!Array.isArray(v) || v.length > 12) return { error: "bad_sectors" };
        const merged = cur.sectors.map(s => ({ ...s }));
        for (const x of v) {
          const { id, name, enabled } = (x ?? {}) as Record<string, unknown>;
          const s = merged.find(m => m.id === id);
          if (!s) return { error: "unknown_sector" };
          if (enabled !== undefined) { if (typeof enabled !== "boolean") return { error: "bad_sector_enabled" }; s.enabled = enabled; }
          if (name !== undefined) { const n = cleanText(name, 30); if (!n) return { error: "bad_sector_name" }; s.name = n; }
        }
        next.sectors = merged; break;
      }
      case "places": { const r = validatePlaces(v); if (typeof r === "string") return { error: r }; next.places = r; break; }
      case "time_zone_mode": case "time_zone": {
        // PATCH {time_zone_mode: "auto" | "<IANA zone>"}; {time_zone: "<zone>"} fixes that zone.
        const r = setZoneMode(v);
        if ("error" in r) return { error: r.error };
        break;
      }
      case "typical_week": break; // after places, below
      default: return { error: `unknown_setting: ${k}` };
    }
  }
  const places = (next.places as Place[] | undefined) ?? cur.places;
  if ("typical_week" in b || next.places) {
    const r = validateWeek("typical_week" in b ? b.typical_week : cur.typical_week, places);
    if (typeof r === "string") return { error: r };
    next.typical_week = r;
  }
  const now = c.now();
  c.db.transaction(() => {
    for (const [k, v] of Object.entries(next)) {
      c.db.query("INSERT INTO app_settings (key, json, updated_at) VALUES ($k, $j, $t) ON CONFLICT(key) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at")
        .run({ k, j: JSON.stringify(v), t: now });
    }
  })();
  if (Object.keys(next).length) publish("settings");
  return getAppSettings();
}

export function settingsRoutes(router: Router): void {
  // The owner profile (src/owner.ts) reads the saved name and "about" from here.
  setOwnerStore({ get: () => { if (!tryCtx()) return null; const a = getAppSettings(); return { name: a.user_name, about: a.user_about }; } });
  router.add("GET", "/api/settings/app", () => json(getAppSettings()));
  router.add("GET", "/api/settings/time-zone", () => json(zoneStatus()));
  const patch = (_req: Request, { body }: { body: Record<string, unknown> }) => {
    const r = patchAppSettings(body);
    return "error" in r ? fail(400, r.error) : json(r);
  };
  router.add("PATCH", "/api/settings/app", patch);
  router.add("PUT", "/api/settings/app", patch);
}
