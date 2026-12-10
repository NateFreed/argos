// Tools other branches add to the hub's MCP server (scripts/hub-mcp.ts). Each file, when present,
// exports `{ tools: [{ name, description, inputSchema, handler(args, api) }] }` (also accepted:
// `call` or `run` instead of `handler`, and the list as the default export).
//
//   src/drop/mcp-tools.ts     drop_file, for every sector
//   src/study/mcp-tools.ts    Study only (may replace a core tool of the same name for Study)
//   src/builder/mcp-tools.ts  Builder only (may replace a core tool of the same name for Builder)
//
// The handlers run inside the MCP process Claude Code starts for one agent, so they can read who
// is calling from that process's environment (HUB_BUILDER_AGENT, ...) and its cwd. `api` is
// `api(path, { method, body })` -> parsed JSON (throws on an HTTP error), with .get/.post/.patch/.del
// too, calling the hub on 127.0.0.1 with the sector's agent token.
//
// Kept free of hub imports so the MCP process loads quickly.

import { existsSync } from "node:fs";
import { join } from "node:path";

export type ExtTool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  sectors: string[];
  /** May replace a core tool with the same name for its sectors. */
  overrides: boolean;
  from: string;
  handler: (args: Record<string, unknown>, api: unknown) => unknown;
};

const SRC = join(import.meta.dir, "..");
export const EXTENSIONS = [
  { from: "drop", file: join(SRC, "drop", "mcp-tools.ts"), sectors: ["secretary", "study", "builder"], overrides: false },
  { from: "study", file: join(SRC, "study", "mcp-tools.ts"), sectors: ["study"], overrides: true },
  { from: "builder", file: join(SRC, "builder", "mcp-tools.ts"), sectors: ["builder"], overrides: true },
];
const NAME = /^[a-z][a-z0-9_]{1,47}$/;

/** Tests (and trying a tool out): HUB_EXTRA_MCP_TOOLS="study=/path/tools.ts,builder=/path/other.ts". */
function extra(env: Record<string, string | undefined>) {
  return (env.HUB_EXTRA_MCP_TOOLS ?? "").split(",").map(e => e.trim()).filter(Boolean).map(e => {
    const i = e.indexOf("=");
    return { from: "extra", file: e.slice(i + 1), sectors: [e.slice(0, i)], overrides: false };
  });
}

export async function loadExtensions(log: (m: string) => void = m => console.error(m), env: Record<string, string | undefined> = process.env): Promise<ExtTool[]> {
  const out: ExtTool[] = [];
  for (const ext of [...EXTENSIONS, ...extra(env)]) {
    if (!existsSync(ext.file)) continue;
    try {
      const mod = await import(ext.file);
      const list = (mod.tools ?? (Array.isArray(mod.default) ? mod.default : mod.default?.tools) ?? []) as any[];
      for (const t of list) {
        const fn = t?.handler ?? t?.call ?? t?.run;
        if (!t || typeof t.name !== "string" || !NAME.test(t.name) || typeof fn !== "function") { log(`hub tools: skipped a bad tool in ${ext.from}/mcp-tools.ts`); continue; }
        if (out.some(o => o.name === t.name && o.sectors.some(s => ext.sectors.includes(s)))) { log(`hub tools: ${t.name} from ${ext.from} is already taken; skipped`); continue; }
        out.push({
          name: t.name, description: String(t.description ?? t.name).slice(0, 2000), inputSchema: t.inputSchema ?? t.input_schema ?? { type: "object" },
          sectors: ext.sectors, overrides: ext.overrides, from: ext.from, handler: (a, api) => fn.call(t, a, api),
        });
      }
    } catch (e) {
      log(`hub tools: couldn't load ${ext.from}/mcp-tools.ts: ${(e as Error).message}`);
    }
  }
  return out;
}
