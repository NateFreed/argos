// The agent's tools in /api/voice/reply, as OpenAI-style tool calls through llama-server.
//
//   add_task         run by the page (onAction {type:'add_task', ...}); the bridge reports {ok, reason}
//   set_speech_rate  run by the bridge (NucVoice.setRate), then shown to the page as {type:'rate'}
//   note_request     run here: saved as "From voice: ..." in voice_requests (GET /api/voice/requests)
//                    and, in the hub, sent to the app's own Builder project as a board item (src/builder/requests.ts)
//   ask_claude       run here: the sector's lead with its tools (Secretary, Study: runner.ts askByVoice),
//                    else Claude Code headless with no tools (claude.ts)
//
// The model's arguments are checked and cut to size here before anything runs.

import { clip } from "./prompt";

export type ToolName = "add_task" | "set_speech_rate" | "note_request" | "ask_claude";
export const TOOL_NAMES: ToolName[] = ["add_task", "set_speech_rate", "note_request", "ask_claude"];
/** Run in the browser: the hub hands them to the bridge and waits for the next request. */
export const PAGE_TOOLS = new Set<ToolName>(["add_task", "set_speech_rate"]);
/** Offered when the page doesn't say which tools it has (an older bridge). */
export const DEFAULT_TOOLS: ToolName[] = ["note_request", "ask_claude"];

export const RATE = { min: 0.8, max: 1.4, normal: 1.1 } as const;
/** What a flexible to-do can need (the core tasks' `needs` tags). */
export const NEEDS = ["home", "out", "campus", "car", "computer", "quiet", "daylight"];

export type ToolCall = { id: string; name: string; args: Record<string, unknown> };
export type ToolResult = { ok: boolean; reason?: string };
export type Step = { call: ToolCall; result: ToolResult };

/** Today in the hub's time zone, as the agent should say and write it. */
export function today(now = new Date()) {
  const pad = (n: number) => String(n).padStart(2, "0");
  const iso = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const spoken = now.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" });
  return { iso, spoken };
}

function addDays(iso: string, n: number) {
  const [y, m, d] = iso.split("-").map(Number);
  const t = new Date(y!, m! - 1, d! + n);
  return today(t).iso;
}

export function clampRate(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  if (!Number.isFinite(n)) return null;
  return Math.round(Math.min(RATE.max, Math.max(RATE.min, n)) * 20) / 20;
}

/** The tools the model is offered, described for this turn (the current speed and date). */
export function toolSpecs(names: ToolName[], ctx: { rate: number; todayIso: string }) {
  const specs: Record<ToolName, object> = {
    add_task: {
      name: "add_task",
      description: "Add a to-do to the owner's list in this app. Their list, their plan, their agenda and their day all mean this list: when they ask to add, put or schedule something on any of them, use this.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "Short and clear." },
          when: { type: "string", description: `Only if the owner names a day: 'today' or YYYY-MM-DD (today is ${ctx.todayIso}).` },
          within_days: { type: "integer", description: "For 'sometime in the next ...' with no day: how many days from today (two weeks = 14). The app finds the time." },
          needs: { type: "array", items: { type: "string", enum: ["home", "out", "campus", "car", "computer", "quiet", "daylight"] }, description: "Where or what it needs, if clear (a haircut at home: home)." },
          duration_min: { type: "integer", description: "Rough minutes, if obvious." },
          urgent: { type: "boolean", description: "Only if the owner says it's urgent." },
          note: { type: "string", description: "Extra detail only. Leave it out if it would repeat the title." },
        },
        required: ["title"],
      },
    },
    set_speech_rate: {
      name: "set_speech_rate",
      description: `Set your speaking speed, ${RATE.min} to ${RATE.max} (1.0 is normal; now ${ctx.rate}). "A bit" is about 0.1.`,
      parameters: { type: "object", properties: { value: { type: "number" } }, required: ["value"] },
    },
    note_request: {
      name: "note_request",
      description: "Send a change request for this app (a feature, a fix, something you can't do) to the owner's builders: the Claude agents in the app's own Builder project, who start on it. Use it whenever they ask you to tell Claude or the builders about a change. It changes nothing now: they approve any change before it ships.",
      parameters: { type: "object", properties: { text: { type: "string", description: "In the owner's words, with the details they gave." } }, required: ["text"] },
    },
    ask_claude: {
      name: "ask_claude",
      description: "Ask Claude, a stronger model; its answer is read to the owner. For when they ask for Claude, needs depth or knowledge, or asks about their email, calendar or tasks or wants something done with them. The app says 'Let me ask Claude', so say nothing first.",
      parameters: {
        type: "object",
        properties: {
          question: { type: "string", description: "Complete on its own, with the details Claude needs." },
          depth: { type: "string", enum: ["quick", "deep"], description: "deep only if hard or they want care." },
        },
        required: ["question"],
      },
    },
  };
  return names.map(n => ({ type: "function", function: specs[n] }));
}

/** The model's arguments for a tool, checked and normalized; or the reason they can't be used. */
export function checkArgs(name: string, raw: unknown, todayIso: string): { ok: true; args: Record<string, unknown> } | { ok: false; reason: string } {
  let a: Record<string, unknown>;
  if (typeof raw === "string") {
    try { a = raw.trim() ? JSON.parse(raw) : {}; } catch { return { ok: false, reason: "the arguments weren't valid JSON" }; }
  } else a = (raw ?? {}) as Record<string, unknown>;
  if (!a || typeof a !== "object" || Array.isArray(a)) return { ok: false, reason: "the arguments must be an object" };

  switch (name) {
    case "add_task": {
      const title = clip(a.title, 120);
      if (!title) return { ok: false, reason: "a to-do needs a title" };
      const withinRaw = Number(a.within_days);
      const within = Number.isFinite(withinRaw) && withinRaw >= 1 ? Math.min(365, Math.round(withinRaw)) : null;
      const needs = Array.isArray(a.needs) ? [...new Set(a.needs.filter((n): n is string => typeof n === "string" && NEEDS.includes(n)))] : [];
      const durRaw = Number(a.duration_min);
      const duration = Number.isFinite(durRaw) && durRaw >= 5 ? Math.min(600, Math.round(durRaw)) : null;
      const extra = { ...(within && typeof a.when !== "string" ? { within_days: within } : {}), ...(needs.length ? { needs } : {}), ...(duration ? { duration_min: duration } : {}) };
      if (within && (typeof a.when !== "string" || !a.when.trim())) {
        const note = clip(a.note, 500);
        return { ok: true, args: { title, urgent: a.urgent === true || a.urgent === "true", ...(note ? { note } : {}), ...extra, within_days: within } };
      }
      let when = typeof a.when === "string" ? a.when.trim().toLowerCase() : "today";
      if (when === "" || when === "now" || when === "tonight") when = "today";
      if (when === "tomorrow") when = addDays(todayIso, 1);
      if (when === todayIso) when = "today";
      if (when !== "today") {
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(when);
        const d = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
        if (!m || !d || d.getMonth() !== Number(m[2]) - 1 || d.getDate() !== Number(m[3])) return { ok: false, reason: "when must be 'today' or a date as YYYY-MM-DD" };
      }
      const note = clip(a.note, 500);
      return { ok: true, args: { title, when, urgent: a.urgent === true || a.urgent === "true", ...(note ? { note } : {}), ...extra } };
    }
    case "set_speech_rate": {
      const value = clampRate(a.value ?? a.rate ?? a.speed);
      if (value === null) return { ok: false, reason: `the speed must be a number from ${RATE.min} to ${RATE.max}` };
      return { ok: true, args: { value } };
    }
    case "note_request": {
      const text = clip(a.text ?? a.request, 1000);
      if (!text) return { ok: false, reason: "the request is empty" };
      return { ok: true, args: { text } };
    }
    case "ask_claude": {
      const question = clip(a.question, 2000);
      if (!question) return { ok: false, reason: "the question is empty" };
      return { ok: true, args: { question, depth: a.depth === "deep" ? "deep" : "quick" } };
    }
    default:
      return { ok: false, reason: `there is no tool called ${clip(name, 40) || "that"}` };
  }
}

/** The tool steps the bridge sends back (earlier in this turn): checked, capped, ids kept. */
export function normalizeSteps(v: unknown, max = 6): Step[] {
  if (!Array.isArray(v)) return [];
  const out: Step[] = [];
  for (const s of v.slice(0, max)) {
    const call = (s as { call?: unknown })?.call as { id?: unknown; name?: unknown; args?: unknown } | undefined;
    const result = (s as { result?: unknown })?.result as { ok?: unknown; reason?: unknown } | undefined;
    if (!call || !result || typeof call.name !== "string" || !TOOL_NAMES.includes(call.name as ToolName)) continue;
    const id = clip(call.id, 64).replace(/[^\w-]/g, "") || `call_${out.length}`;
    let args: Record<string, unknown> = {};
    if (call.args && typeof call.args === "object" && !Array.isArray(call.args)) {
      const json = JSON.stringify(call.args);
      args = json.length <= 3000 ? call.args as Record<string, unknown> : {};
    }
    const reason = clip(result.reason, 200);
    out.push({ call: { id, name: call.name, args }, result: { ok: result.ok === true, ...(reason ? { reason } : {}) } });
  }
  return out;
}

/** Which tools this page has: the ones it lists that exist, or the hub's own by default. */
export function offeredTools(v: unknown): ToolName[] {
  if (!Array.isArray(v)) return DEFAULT_TOOLS.slice();
  return TOOL_NAMES.filter(n => v.includes(n));
}
