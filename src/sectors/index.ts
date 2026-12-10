// registerSectors(app, db, opts): the sector leads (Secretary and Study), headless Claude Code
// sessions woken when something needs a decision. One line in server.ts, after registerCore:
//
//   const sectors = await registerSectors(app, db, { dataDir: config.dataDir, port: config.port, jobs: background });
//
// Routes:
//   GET  /api/sectors                          state, last run and runs today, per lead
//   POST /api/sectors/:id/reset                start a fresh conversation next time
//   GET  /api/sectors/:id/skills               skill drafts (off) and saved skills
//   POST /api/sectors/:id/skills/:name/save    turn a draft on (moves it into .claude/skills/)
//   POST /api/sectors/:id/skills/:name/discard set a draft aside
//   GET  /api/sectors/:id/agent/tools          } for scripts/hub-mcp.ts only: need the sector's
//   POST /api/sectors/:id/agent/call           } X-Hub-Agent token (in the MCP config, 0600)
//
// For the Builder branch: setBuilderWake(fn) receives the owner's messages in builder:* threads (the
// core has one wake hook and the leads own it); hubMcpConfig("builder") is an MCP config with the
// hub tools for the Builder sector (no mail); runClaude is in src/claude/run.ts.

import type { Database } from "bun:sqlite";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { findClaude, runClaude, type RunOptions, type RunResult } from "../claude/run";
import { registerJob, startJobs } from "../jobs/index";
import { fail, hostsFromEnv, json, Router } from "../mail/http";
import { publish } from "../events";
import { setWakeHook } from "../threads";
import { ALL_SECTORS, LEADS, type LeadId, type Paths, sectorDir, sectorPaths } from "./defs";
import { ensureLeadFolder, mcpConfigPath, writeMcpConfig } from "./folders";
import { rebuildNow } from "./notebook";
import { type BuilderWake, createSectorTables, Leads, type SweepSource } from "./runner";
import { discardSkill, listSkills, saveSkill, SKILL_NAME } from "./skills";
import { loadExtensions } from "./extensions";
import { asHubTools, callTool, CORE_TOOLS, type HubTool, inProcessHub, toolsFor } from "./tools";

export type SectorsOptions = {
  /** The hub's data folder (config.dataDir): the MCP configs live in <dataDir>/sectors/. */
  dataDir: string;
  /** The hub's port, for scripts/hub-mcp.ts. */
  port: number;
  /** Register the sweep, now.md and skills jobs. Default true; false for dev copies. */
  jobs?: boolean;
  boxName?: string;
  env?: Record<string, string | undefined>;
  /** Tests: a fake runner. */
  run?: (o: RunOptions) => Promise<RunResult>;
  debounceMs?: number;
  log?: (m: string) => void;
  allowedHosts?: string[];
};

export type Sectors = { leads: Leads; paths: Paths; tools: HubTool[]; tokens: Map<string, string> };

let current: Sectors | null = null;

export async function registerSectors(app: { handle: (req: Request) => Promise<Response> }, db: Database, opts: SectorsOptions): Promise<Sectors> {
  const log = opts.log ?? console.log;
  createSectorTables(db);
  const paths = sectorPaths(opts.dataDir, opts.env ?? process.env);
  const tools = [...CORE_TOOLS, ...asHubTools(await loadExtensions(log))];
  const tokens = new Map<string, string>(ALL_SECTORS.map(s => [s, randomBytes(24).toString("hex")]));
  const boxName = opts.boxName ?? (opts.env ?? process.env).HUB_BOX_NAME ?? "Argos";
  for (const id of LEADS) {
    try { ensureLeadFolder(id, paths, toolsFor(id, tools), boxName); } catch (e) { log(`sectors: couldn't prepare ${id}'s folder: ${(e as Error).message}`); }
  }
  for (const s of ALL_SECTORS) writeMcpConfig(paths, s, { port: opts.port, token: tokens.get(s)! });

  const hub = inProcessHub(app);
  const env = opts.env ?? process.env;
  const forceModel = ["haiku", "sonnet", "opus"].includes(env.HUB_LEADS_MODEL ?? "") ? env.HUB_LEADS_MODEL as "haiku" : undefined;
  if (forceModel) log(`sectors: every lead run uses ${forceModel} (HUB_LEADS_MODEL)`);
  const leads = new Leads({ db, hub, paths, tools, run: opts.run ?? runClaude, claudeReady: opts.run ? undefined : () => findClaude() !== null, debounceMs: opts.debounceMs, forceModel, log });
  setWakeHook(leads.onOwnerMessage);
  leads.resumeWaiting();

  const router = new Router(opts.allowedHosts ?? hostsFromEnv(), log);
  const isSector = (id: string) => (ALL_SECTORS as readonly string[]).includes(id);
  const isLead = (id: string) => (LEADS as string[]).includes(id);

  router.add("GET", "/api/sectors", () => json(leads.status()));
  router.add("POST", "/api/sectors/:id/reset", (_req, { params }) => {
    if (!isLead(params.id!)) return fail(404, "no_such_sector");
    leads.resetSession(params.id!);
    return json({ ok: true });
  });
  router.add("GET", "/api/sectors/:id/skills", (_req, { params }) => {
    if (!isSector(params.id!)) return fail(404, "no_such_sector");
    return json(listSkills(sectorDir(paths, params.id!)));
  });
  for (const action of ["save", "discard"] as const) {
    router.add("POST", `/api/sectors/:id/skills/:name/${action}`, (_req, { params }) => {
      if (!isSector(params.id!)) return fail(404, "no_such_sector");
      if (!SKILL_NAME.test(params.name!)) return fail(400, "bad_name");
      const r = (action === "save" ? saveSkill : discardSkill)(sectorDir(paths, params.id!), params.name!);
      if ("error" in r) return fail(r.status, r.error);
      log(`sectors: skill ${params.id}/${params.name} ${action === "save" ? "saved (on)" : "discarded"}`);
      publish("sectors", params.id!);
      return json({ ok: true, ...listSkills(sectorDir(paths, params.id!)) });
    });
  }

  // The MCP script's side door: only with the sector's own token.
  const authed = (req: Request, id: string) => {
    const want = tokens.get(id);
    const got = req.headers.get("x-hub-agent") ?? "";
    return !!want && got.length === want.length && timingSafeEqual(Buffer.from(got), Buffer.from(want));
  };
  router.add("GET", "/api/sectors/:id/agent/tools", (req, { params }) => {
    if (!isSector(params.id!) || !authed(req, params.id!)) return fail(403, "agent_token_required");
    return json({ tools: toolsFor(params.id!, tools).filter(t => !t.local).map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) });
  });
  router.add("POST", "/api/sectors/:id/agent/call", async (req, { params, body }) => {
    const id = params.id!;
    if (!isSector(id) || !authed(req, id)) return fail(403, "agent_token_required");
    const tool = toolsFor(id, tools).find(t => t.name === body.name && !t.local);
    if (!tool) return fail(404, "unknown_tool");
    const args = body.arguments && typeof body.arguments === "object" && !Array.isArray(body.arguments) ? body.arguments as Record<string, unknown> : {};
    const r = await callTool(tool, args, leads.toolCtx(id, hub, paths.sectorsDir));
    log(`sectors: ${id} used ${tool.name}${r.isError ? " (error)" : ""}`);
    return json(r);
  }, { maxBody: 64 * 1024 });

  router.mount(app);

  if (opts.jobs !== false) {
    registerJob({ name: "sector-sweep", every: "30m", engine: "haiku", firstRunDelayMs: 5 * 60_000, timeoutMs: 20 * 60_000,
      description: "Sector leads: board items and decisions, in one batch per sector (only when something is new)",
      run: async ctx => { const r = await leads.sweepAll(); ctx.log(JSON.stringify(r)); } });
    registerJob({ name: "notebook-now", every: "5m", engine: "none", firstRunDelayMs: 30_000,
      description: "Rebuilds ~/notebook/now.md when the day, tasks, deadlines or calendar change",
      run: async () => { await rebuildNow(hub, paths.notebookDir, log); } });
    registerJob({ name: "skills-tidy", cron: "0 10 * * 0", engine: "local",
      description: "Weekly: review the sectors' skills and propose merges or retirements (not built yet)",
      run: async ctx => { ctx.log("skills tidy-up is a stub in version 1"); } });
    startJobs(db);
  }

  current = { leads, paths, tools, tokens };
  return current;
}

/** Builder's branch: The owner's messages in builder:* threads come here (one wake hook in core; the leads own it). */
export function setBuilderWake(fn: BuilderWake | null): void {
  if (!current) throw new Error("registerSectors first");
  current.leads.builderWake = fn;
}

/** A sector module adds things that need its lead's decision to the 30-minute sweep. */
export function registerSweepSource(sector: LeadId, fn: SweepSource): void {
  if (!current) throw new Error("registerSectors first");
  current.leads.addSweepSource(sector, fn);
}

/** Path of the MCP config with the hub tools for a sector (for runClaude's mcpConfig). */
export function hubMcpConfig(sector: string): string {
  if (!current) throw new Error("registerSectors first");
  return mcpConfigPath(current.paths, sector);
}

/** The hub MCP server entry for an MCP config, with extra environment (e.g. HUB_BUILDER_PROJECT,
    HUB_BUILDER_AGENT for one Builder agent): { mcpServers: { hub: hubMcpServer("builder", {...}) } }. */
export function hubMcpServer(sector: string, extraEnv: Record<string, string> = {}): Record<string, unknown> {
  if (!current) throw new Error("registerSectors first");
  const cfg = JSON.parse(readFileSync(mcpConfigPath(current.paths, sector), "utf8"));
  const hub = cfg.mcpServers.hub;
  return { ...hub, env: { ...hub.env, ...extraEnv } };
}

/** Which sector's agent token a request carries (X-Hub-Agent), or null. For other branches' agent routes. */
export function agentSector(req: Request): string | null {
  if (!current) return null;
  const got = req.headers.get("x-hub-agent") ?? "";
  for (const [sector, want] of current.tokens) {
    if (got.length === want.length && timingSafeEqual(Buffer.from(got), Buffer.from(want))) return sector;
  }
  return null;
}

/** The allowedTools entries for a sector's hub tools: ["mcp__hub__recall", ...]. */
export function hubToolNames(sector: string): string[] {
  if (!current) throw new Error("registerSectors first");
  return toolsFor(sector, current.tools).map(t => `mcp__hub__${t.name}`);
}

/** Tests. */
export function resetSectorsForTests(): void {
  current = null;
}
