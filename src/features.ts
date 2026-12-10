// What this box has set up, for the app to show or hide things:
//
//   GET /api/features  { voice, llm, mail, claude, builder }
//
//   voice    HUB_STT_URL, HUB_LLM_URL and HUB_TTS_URL are all set (src/localai.ts)
//   llm      HUB_LLM_URL is set (briefs and other small text jobs)
//   mail     HUB_MAIL=on
//   claude   Claude Code was found (HUB_CLAUDE_BIN, or `claude` on PATH)
//   builder  the Builder sector can run its agents (needs Claude Code)
//
// Only booleans: no URLs, paths or keys. Checked again on each request (cheap), so installing
// Claude Code shows up without a restart.

import { findClaude } from "./claude/run";
import { localAi } from "./localai";
import { sameOriginOnly } from "./voice/access";

export type Features = { voice: boolean; llm: boolean; mail: boolean; claude: boolean; builder: boolean };

export function features(env: Record<string, string | undefined> = process.env): Features {
  const ai = localAi(env);
  const claude = findClaude(env) !== null;
  return { voice: ai.voice, llm: !!ai.llmUrl, mail: env.HUB_MAIL === "on", claude, builder: claude };
}

/** One line for the start-up log, e.g. "voice off, llm on, mail off, claude on". */
export function describeFeatures(f: Features): string {
  return (["voice", "llm", "mail", "claude"] as const).map(k => `${k} ${f[k] ? "on" : "off"}`).join(", ");
}

type HubApp = { handle: (req: Request) => Response | Promise<Response> };

export function registerFeatures(app: HubApp, get: () => Features = () => features()) {
  const inner = app.handle;
  app.handle = (req: Request) => {
    if (new URL(req.url).pathname !== "/api/features") return inner(req);
    const headers = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
    if (req.method !== "GET") return new Response(JSON.stringify({ error: "method_not_allowed" }), { status: 405, headers: { ...headers, Allow: "GET" } });
    const bad = sameOriginOnly(req);
    if (bad) return new Response(JSON.stringify({ error: bad.error }), { status: bad.status, headers });
    return new Response(JSON.stringify(get()), { headers });
  };
}
