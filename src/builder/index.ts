// Builder: projects with a coordinator and helper agents (Claude Code sessions), their threads,
// proposal cards, tasks and tiles. Wiring (server.ts):  registerBuilder(app, db)
//
//   /api/builder/*              this module's routes (below)
//   /api/threads/builder:*      the owner's messages through core's thread API wake the agent (this module
//                               watches those POSTs; core and leads need to know nothing about Builder)
//   exports (mcp-tools.ts)      the agents' tools, for scripts/hub-mcp.ts --sector builder
//
// Agents are run by agents.ts; shipping a change to this app itself is merge.ts.

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { findClaude } from "../claude/run";
import { userFolders } from "../config";
import { hubTimeZone } from "../hubtz";
import { defaultRun, Runtime, type RunFn } from "./agents";
import { artifactHeaders, Artifacts, hubAncestors } from "./artifacts";
import { coreHost, type Host } from "./host";
import { execCmd, hubRepo, mergeBranch, restartHubSoon, type Exec } from "./merge";
import { checkHost, hostsFromEnv } from "../mail/http";
import { APP_RULES_MARK, appRules, MAX_THREADS } from "./prompts";
import { AGENT_ICONS, cleanIcon, COORDINATOR, EFFORTS, MODELS, parseThread, slug, Store, threadOf, type Agent, type Effort, type Model, type Msg, type Project } from "./store";
import { DEFAULT_MODE, EDIT_TOOLS, familyNoun, familyOf, isSessionMode as isMode, MODE_LABEL, permissionSummary } from "../claude/modes";

const isModel = (v: unknown): v is Model => (MODELS as readonly unknown[]).includes(v);
const isEffort = (v: unknown): v is Effort => (EFFORTS as readonly unknown[]).includes(v);

export type BuilderOptions = {
  run?: RunFn; host?: Host; now?: () => number; tz?: string; log?: (m: string) => void;
  /** Where "New project" folders live. Default HUB_PROJECTS_DIR or ~/Projects. */
  projectsRoot?: string;
  /** This app's own checkout and its worktrees folder. Defaults HUB_REPO_DIR and HUB_WORKTREE_DIR (merge.ts). */
  selfApp?: { dir: string; workdir: string } | false;
  /** false in dev copies and tests: no board polling, no wake-up at start-up. */
  background?: boolean;
  dataDir?: string; hubUrl?: string;
  exec?: Exec; testCmd?: string[]; restart?: () => void;
  allowedHosts?: string[]; retryMs?: number; maxHops?: number; mcpScript?: string; mcpCommand?: string;
  /** How long a coordinator run may take (tests); default COORD_RUN_MINUTES. */
  coordRunMs?: number;
  /** Is Claude Code installed? Default: findClaude() with the real runner, always with a test runner. */
  claudeReady?: () => boolean;
  /** The shared notebook (HUB_NOTEBOOK_DIR, see userFolders); a project's notes are in projects/<id>/. */
  notebookDir?: string;
};

type HubApp = { handle: (req: Request) => Response | Promise<Response> };

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'",
};
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { ...SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
const fail = (status: number, error: string) => json({ error }, status);
/** The same check as app.ts's checkPost: no other site's page may write here (CSRF), JSON only. */
function checkPost(req: Request): Response | null {
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return fail(403, "cross_site");
  const origin = req.headers.get("origin");
  if (origin) {
    let o: string;
    try { o = new URL(origin).host; } catch { return fail(403, "bad_origin"); }
    const hosts = [req.headers.get("host"), req.headers.get("x-forwarded-host")].filter(Boolean);
    if (!hosts.includes(o)) return fail(403, "cross_origin");
  }
  if (!(req.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) return fail(415, "json_only");
  if (Number(req.headers.get("content-length") || 0) > 8 * 1024) return fail(413, "too_large");
  return null;
}
const clip = (s: unknown, n: number) => (typeof s === "string" ? s.trim().slice(0, n) : "");

export type Builder = ReturnType<typeof registerBuilder>;

/** After the hub restarts. A run in flight died with the old process: its agent still says "working",
    and the messages it was given are already behind its cursor, so nothing would ever wake it. Put it
    back to idle and give it a note that wakes it (runtime.wakeAll at start), so it picks up where it
    left off on its own. An agent cut off twice within RESUME_WINDOW_MS is not resumed a third time
    (a run that keeps dying with the hub, e.g. one that restarts it): it waits for the owner or the coordinator. */
export const RESUME_WINDOW_MS = 30 * 60_000;
export function recoverInterrupted(store: Store, now: number = Date.now()): number {
  const stuck = store.allActiveAgents().filter(a => a.status === "working");
  store.closeOpenRuns("stopped by a restart of the hub");
  for (const a of stuck) {
    store.setAgent(a.project, a.id, { status: "idle" });
    const thread = threadOf(a.project, a.id);
    const recent = store.thread(thread, { limit: 60 }).filter(m => m.meta?.interrupted && now - m.created_at < RESUME_WINDOW_MS).length;
    const resume = recent < 2;
    store.addMessage({ thread, role: "system", kind: "status", meta: { interrupted: true, resumed: resume },
      text: resume ? "The hub restarted during this run. Picking up where it left off." : "The hub restarted during this run again, so it stopped partway. Send a message to carry on." });
    // Not quiet when resuming: an unquiet delivery is work, so wakeAll runs the agent again.
    store.addMessage({ thread, role: "system", kind: "status", text: "Your last run was cut off when the hub restarted. Check where you got to (files, git status, your thread) and carry on with the task; don't redo finished steps.", meta: { deliver: true, quiet: !resume } });
    if (a.id !== COORDINATOR) store.addMessage({ thread: threadOf(a.project), role: "system", kind: "status", meta: { deliver: true, quiet: true },
      text: resume ? `${a.name} (id ${a.id}) was cut off by a hub restart and is resuming on its own.` : `${a.name} (id ${a.id}) stopped partway when the hub restarted (again). It carries on once you or the owner message it.` });
  }
  return stuck.length;
}

export function registerBuilder(app: HubApp, db: Database, opts: BuilderOptions = {}) {
  const log = opts.log ?? ((m: string) => console.log(m));
  const now = opts.now ?? Date.now;
  const host = opts.host ?? coreHost(app, log);
  const store = new Store(db, now, (k, id) => host.publish(k, id));
  const home = process.env.HOME || homedir();
  const projectsRoot = opts.projectsRoot ?? userFolders().projects;
  const dataDir = opts.dataDir ?? join(process.env.XDG_DATA_HOME || join(home, ".local", "share"), "argos");
  const background = opts.background ?? process.env.HUB_BACKGROUND !== "off";
  const hubUrl = opts.hubUrl ?? `http://127.0.0.1:${process.env.HUB_PORT || 11500}`;
  const repoRoot = join(import.meta.dir, "..", "..");
  const mcpScript = opts.mcpScript ?? join(repoRoot, "scripts", "builder-mcp.ts");
  const testCmd = opts.testCmd ?? [process.execPath, "test"];
  const runtime = new Runtime({
    store, host, run: opts.run ?? defaultRun, now, get tz() { return opts.tz ?? hubTimeZone(); }, log,
    mcpDir: join(dataDir, "builder-mcp"), path: [dirname(process.execPath), "/usr/local/bin", "/usr/bin", "/bin"].join(":"), hubUrl, mcpScript, mcpCommand: opts.mcpCommand ?? process.execPath,
    retryMs: opts.retryMs, maxHops: opts.maxHops, coordRunMs: opts.coordRunMs,
    claudeReady: opts.claudeReady ?? (opts.run ? undefined : () => findClaude() !== null),
  });
  const arts = new Artifacts(db, join(dataDir, "artifacts"), now);
  const notebookDir = opts.notebookDir ?? userFolders().notebook;
  const allowedHosts = opts.allowedHosts ?? hostsFromEnv();
  const exec = opts.exec ?? execCmd;
  const restart = opts.restart ?? (() => restartHubSoon());

  // ---------------------------------------------------------------- this app's own project (id "self-app")
  // Seeded when the hub runs from a git checkout, so it can improve itself through Builder.
  function seedNucApp() {
    if (opts.selfApp === false) return;
    const repo = hubRepo();
    const dir = opts.selfApp?.dir ?? repo.dir;
    const workdir = opts.selfApp?.workdir ?? repo.worktrees;
    if (store.project("self-app") || (!opts.selfApp && !existsSync(join(dir, ".git")))) return;
    try { mkdirSync(workdir, { recursive: true }); } catch {}
    store.addProject({
      id: "self-app", name: "Argos (this app)", dir, workdir, kind: "self-app",
      description: "This app: the hub, the screens and the agents. Changes are made on a branch and shipped from a card in the chat.",
      instructions: appRules(dir, workdir),
    });
    store.addAgent({ project: "self-app", name: "Coordinator", role: "Plans the work on this app and keeps the team on track", coordinator: true });
  }
  seedNucApp();

  // ---------------------------------------------------------------- views
  function agentView(p: Project, a: Agent) {
    const t = threadOf(p.id, a.id);
    const asks = store.openQuestions(t);
    const props = a.is_coordinator ? store.openProposals(p.id) : [];
    const running = runtime.isRunning(p.id, a.id);
    const status = a.status === "stopped" || a.status === "paused" ? a.status
      : asks.length || props.length ? "waiting" : running ? "working" : a.status === "done" ? "done" : a.status === "working" ? "working" : "idle";
    const last = store.lastMessage(t);
    return {
      id: a.id, name: a.name, role: a.role, task: a.task, hue: a.hue, model: a.model, effort: a.effort ?? null, icon: a.icon ?? null, permission_mode: a.permission_mode ?? DEFAULT_MODE, status, coordinator: !!a.is_coordinator,
      context: store.usage<{ tokens: number; window?: number; model?: string }>(`ctx:${p.id}/${a.id}`),
      thread: t, activity: runtime.activity(p.id, a.id), todos: runtime.todos(p.id, a.id),
      waiting: [...asks, ...props].map(m => ({ id: m.id, text: m.text })),
      last: last ? { text: last.text.slice(0, 200), at: last.created_at, role: last.role, kind: last.kind } : null,
    };
  }
  function projectView(p: Project) {
    const agents = store.agents(p.id).map(a => agentView(p, a));
    const co = store.lastMessage(threadOf(p.id));
    const at = Math.max(p.created_at, ...agents.map(a => a.last?.at ?? 0));
    return { ...p, limits: store.usage("limits"), agents, waiting: agents.flatMap(a => a.waiting.map(w => ({ ...w, agent: a.id, agentName: a.name }))), last_activity: at, last_message: co ? co.text.slice(0, 160) : "" };
  }

  // ---------------------------------------------------------------- The owner's messages wake agents
  const woken = new Set<number>();
  async function onOwnerMessage(thread: string, msg: { id: number; role?: string }) {
    const t = parseThread(thread);
    if (!t || (msg.role && msg.role !== "owner") || woken.has(msg.id)) return;
    const a = store.agent(t.project, t.agent);
    if (!a || store.project(t.project)?.status !== "active") return;
    woken.add(msg.id); if (woken.size > 500) woken.clear();
    // Replying in the thread counts as answering whatever the agent had asked. An Allow card it
    // was waiting on comes back as "not now: read their message", which comes next.
    for (const q of store.openQuestions(thread)) {
      if (q.meta?.permission) store.setMeta(q.id, { decision: "deny", typed: 1 });
      await resolveQuestion(q, null);
    }
    if (a.status === "done") store.setAgent(a.project, a.id, { status: "idle" });
    runtime.wake(t.project, t.agent);
  }

  async function resolveQuestion(q: Msg, answer: string | null) {
    store.setMeta(q.id, { answered: 1, ...(answer !== null ? { answer } : {}) });
    const bid = Number(q.meta?.board_id);
    if (bid) { if (answer) await host.boardComment(bid, answer, "The owner"); await host.boardUpdate(bid, { status: "done" }); }
  }

  // ---------------------------------------------------------------- agent tools (called from the MCP process)
  type Ctx = { p: Project; a: Agent; hops: number };
  const ok = (result: unknown) => json({ result });

  async function agentTool(tool: string, b: Record<string, any>): Promise<Response> {
    const p = store.project(String(b.project ?? ""));
    const a = p && store.agent(p.id, String(b.agent ?? ""));
    if (!p || !a || a.status === "stopped") return fail(404, "unknown_agent");
    const ctx: Ctx = { p, a, hops: runtime.hopsOf(p.id, a.id) };
    switch (tool) {
      case "send_to_agent": return sendTo(ctx, String(b.to ?? ""), clip(b.text, 4000), false);
      case "report_to_coordinator":
        if (a.is_coordinator) return fail(400, "You are the coordinator; use send_to_agent or ask_owner.");
        if (b.done) store.setAgent(p.id, a.id, { status: "done" });
        return sendTo(ctx, COORDINATOR, clip(b.text, 4000), true);
      case "ask_owner": return askOwner(ctx, b);
      case "project_tasks": return projectTasks(ctx, b);
      case "add_tile": {
        const asked = b.asked_by_owner === true;
        const r = await host.tileAdd({
          place: `project:${p.id}`, kind: String(b.kind ?? ""), title: clip(b.title, 80), data: b.data ?? {},
          lifetime: b.lifetime ?? (asked ? "permanent" : "today"), until_date: b.until_date ?? null, added_by: a.name.slice(0, 40), proposed: !asked,
        });
        return r ? ok(asked ? "Tile added to the project page." : "Proposed to the owner as a tile they can keep or dismiss.") : fail(400, "The app didn't accept that tile (check kind and data shape against the tile catalog).");
      }
      case "list_agents": return ok(store.agents(p.id).filter(x => x.status !== "stopped").map(x => ({ id: x.id, name: x.name, role: x.role, status: agentView(p, x).status, task: x.task })));
      case "read_thread": {
        const t = store.findAgent(p.id, String(b.agent ?? "coordinator"));
        if (!t) return fail(404, "unknown_agent");
        return ok(store.thread(threadOf(p.id, t.id), { limit: Math.min(Number(b.limit) || 15, 40) }).map(m => `[${m.role === "owner" ? "The owner" : m.author ?? m.role}] ${m.text.slice(0, 600)}`).join("\n") || "(empty)");
      }
      case "open_thread": return openThread(ctx, b);
      case "close_thread": return closeThread(ctx, b);
      case "notify_owner": return notifyOwner(ctx, b);
      case "share_artifact": return shareArtifact(ctx, b);
      case "propose_merge": return proposeMerge(ctx, b);
      case "permission_prompt": return permissionPrompt(ctx, b);
      case "permission_status": return permissionStatus(ctx, b);
      default: return fail(404, "unknown_tool");
    }
  }

  function sendTo(c: Ctx, toRef: string, text: string, toCoordOnly: boolean): Response {
    if (!text) return fail(400, "Say what you want to tell them.");
    const to = store.findAgent(c.p.id, toRef);
    if (!to || to.status === "stopped") return fail(404, `No agent "${toRef}" on this team. Use list_agents.`);
    if (to.id === c.a.id) return fail(400, "That's you.");
    if (toCoordOnly && !to.is_coordinator) return fail(400, "not_coordinator");
    if (c.hops + 1 > runtime.maxHops) return fail(429, `Message chain limit (${runtime.maxHops} hops) reached. Don't message agents about this; tell the owner in your reply instead.`);
    const recent = (db.query("SELECT count(*) n FROM messages WHERE author=$a AND created_at > $t AND json_extract(meta,'$.relay') IS NOT NULL AND thread LIKE $like")
      .get({ a: c.a.id, t: now() - 60_000, like: `builder:${c.p.id}%` }) as { n: number }).n;
    if (recent >= 8) return fail(429, "Too many messages in the last minute. Wait, or tell the owner.");
    store.addMessage({ thread: threadOf(c.p.id, to.id), role: "agent", author: c.a.id, text, engine: "claude", meta: { relay: { from: c.a.id, to: to.id }, hops: c.hops + 1 } });
    runtime.wake(c.p.id, to.id);
    return ok(`Sent to ${to.name}.`);
  }

  async function askOwner(c: Ctx, b: Record<string, any>): Promise<Response> {
    const q = clip(b.question, 500);
    if (!q) return fail(400, "What's the question?");
    const options = Array.isArray(b.options) ? b.options.map((o: unknown) => clip(o, 60)).filter(Boolean).slice(0, 4) : [];
    const item = await host.boardCreate({ from_sector: "builder", to_sector: "builder", title: `${c.a.name}: ${q}`.slice(0, 140), body: clip(b.detail, 500), status: "waiting_owner", project: c.p.id, ...(c.a.is_coordinator ? {} : { agent: c.a.id }) });
    const m = store.addMessage({ thread: threadOf(c.p.id, c.a.id), role: "agent", author: c.a.id, text: q, engine: "claude", kind: "question", meta: { options, detail: clip(b.detail, 500), board_id: item?.id ?? null, answered: 0 } });
    return ok(`Asked the owner (question ${m.id}). End your turn now; you will be woken with their answer.`);
  }

  // ---------------------------------------------------------------- permission prompts (modes that ask)
  // Claude Code calls mcp__hub__permission_prompt when the session's mode asks before an action. The
  // hub answers at once if an earlier Allow covers it, or if the owner has since switched the thread to a
  // mode that wouldn't ask; otherwise it puts an Allow card in the thread (a question, so the thread
  // shows "waiting on you" and the board item reaches their phone). The MCP process polls for their
  // answer for a minute, then gives up and tells the agent to end its turn; a later answer is
  // delivered to the agent and wakes it.
  type Reply = { behavior: "allow" } | { behavior: "deny"; message: string };
  function permissionReply(m: Msg): Reply | null {
    const d = m.meta?.decision, tool = m.meta?.permission?.tool;
    if (!d) return null;
    if (m.meta?.typed) return { behavior: "deny", message: "The owner wrote in the thread instead of answering this. Stop here and end your turn: their message comes next." };
    if (tool === "ExitPlanMode") return d === "deny"
      ? { behavior: "deny", message: "The owner wants more planning before you build. Revise the plan with what they say." }
      : { behavior: "deny", message: "The owner approved the plan. End your turn now: you're started again right away to build it." };
    return d === "deny" ? { behavior: "deny", message: "The owner said no to this. Don't try it again; find another way, or ask them (ask_owner) if you need it." } : { behavior: "allow" };
  }

  async function permissionPrompt(c: Ctx, b: Record<string, any>): Promise<Response> {
    const tool = clip(b.tool_name, 120); if (!tool) return fail(400, "tool_name needed");
    const input: Record<string, unknown> = b.input && typeof b.input === "object" && !Array.isArray(b.input) ? b.input : {};
    const mode = c.a.permission_mode ?? DEFAULT_MODE;
    // The owner may have switched the thread since this run started.
    if (tool !== "ExitPlanMode" && (mode === "bypassPermissions" || (mode === "acceptEdits" && EDIT_TOOLS.has(tool)))) return ok({ reply: { behavior: "allow" } });
    const thread = threadOf(c.p.id, c.a.id);
    const hash = createHash("sha256").update(tool + "\0" + JSON.stringify(input)).digest("hex").slice(0, 16);
    const grant = store.permissionGrant(thread, familyOf(tool), hash);
    if (grant) { if (grant.meta?.decision === "once") store.setMeta(grant.id, { used: 1 }); return ok({ reply: { behavior: "allow" } }); }
    const { label, detail } = permissionSummary(tool, input);
    const text = tool === "ExitPlanMode" ? "Ready to start building?" : `May I ${label}?`;
    const item = await host.boardCreate({ from_sector: "builder", to_sector: "builder", title: `${c.a.name}: ${text}`.slice(0, 140), body: detail.slice(0, 500), status: "waiting_owner", project: c.p.id, ...(c.a.is_coordinator ? {} : { agent: c.a.id }) });
    const m = store.addMessage({ thread, role: "agent", author: c.a.id, text, engine: "claude", kind: "question",
      meta: { permission: { tool, family: familyOf(tool), hash, label, detail, always: `Allow all ${familyNoun(tool)} in this thread` }, options: [], board_id: item?.id ?? null, answered: 0, waiting: 1 } });
    return ok({ id: m.id, reply: null });
  }

  function permissionStatus(c: Ctx, b: Record<string, any>): Response {
    const m = store.message(Number(b.id));
    if (!m || m.thread !== threadOf(c.p.id, c.a.id) || !m.meta?.permission) return fail(404, "not_found");
    let reply = permissionReply(m);
    if (!reply && b.give_up) reply = permissionReply(store.setMeta(m.id, { waiting: 0 }) ?? m);   // an answer may have just landed
    if (reply?.behavior === "allow" && m.meta.decision === "once") store.setMeta(m.id, { used: 1 });
    return ok({ reply });
  }

  async function answerPermission(q: Msg, b: Record<string, any>): Promise<Response> {
    const decision = ["once", "always", "deny"].includes(b.decision) ? b.decision as "once" | "always" | "deny" : null;
    if (!decision) return fail(400, "decision must be once, always or deny");
    const t = parseThread(q.thread)!;
    const p = store.project(t.project), a = store.agent(t.project, t.agent);
    if (!p || !a) return fail(404, "not_found");
    const pm = q.meta.permission as { tool: string; label: string; detail: string; always?: string };
    const plan = pm.tool === "ExitPlanMode";
    if (isMode(b.mode)) store.setAgent(p.id, a.id, { permission_mode: b.mode });
    const said = decision === "deny" ? (plan ? "Keep planning" : "Don't allow") : plan ? `Build (${MODE_LABEL[isMode(b.mode) ? b.mode : a.permission_mode]})` : decision === "always" ? pm.always ?? "Allow all in this thread" : "Allow once";
    await resolveQuestion(q, said);
    const m = store.setMeta(q.id, { decision, used: 0, said })!;
    // The run stopped waiting (or ended, or a plan was approved, which starts a fresh run in the new mode): tell the agent and wake it.
    if (!m.meta.waiting || !runtime.isRunning(p.id, a.id) || (plan && decision !== "deny")) {
      const what = `${pm.label}${pm.detail && !plan ? ": " + pm.detail.slice(0, 200) : ""}`;
      const text = plan
        ? decision === "deny" ? "The owner wants more planning before you build. Revise the plan; their reply in the thread, if any, says what to change." : `The owner approved your plan. Build it now (permission mode: ${MODE_LABEL[store.agent(p.id, a.id)!.permission_mode]}).`
        : decision === "deny" ? `The owner said no to: ${what}. Don't try it again; find another way, or ask them.` : `The owner allowed you to ${what}${decision === "always" ? ` (and all ${familyNoun(pm.tool)} from now on in this thread)` : ""}. Go ahead and do it now.`;
      store.addMessage({ thread: q.thread, role: "system", kind: "status", text, meta: { deliver: true } });
      if (decision === "once") store.setMeta(q.id, { late: 1 });
      if (a.status === "done") store.setAgent(p.id, a.id, { status: "idle" });
      runtime.wake(p.id, a.id);
    }
    return json({ ok: true, message: m, agent: agentView(p, store.agent(p.id, a.id)!) });
  }

  async function projectTasks(c: Ctx, b: Record<string, any>): Promise<Response> {
    const act = String(b.action);
    if (act === "list") return ok((await host.tasks(c.p.id)).map(t => ({ id: t.id, title: t.title, status: t.status, owner: t.kind, note: t.note })));
    if (act === "add") {
      const title = clip(b.title, 200); if (!title) return fail(400, "title needed");
      const t = await host.taskAdd(c.p.id, { title, note: clip(b.note, 500), owner: clip(b.owner, 40) || c.a.id });
      return t ? ok({ id: t.id, title: t.title }) : fail(502, "The task list didn't accept that.");
    }
    const id = Number(b.id); if (!Number.isInteger(id)) return fail(400, "id needed");
    if (!(await host.tasks(c.p.id)).some(t => t.id === id)) return fail(404, "That task isn't in this project.");
    if (act === "done") { await host.taskPatch(id, { status: "done" }); return ok("Done."); }
    if (act === "update") { await host.taskPatch(id, { ...(b.title ? { title: clip(b.title, 200) } : {}), ...(b.note ? { note: clip(b.note, 500) } : {}) }); return ok("Updated."); }
    return fail(400, "unknown action");
  }

  /** The coordinator closes (archives) a thread that is no longer needed. It keeps its history and
      session; the owner can reopen it from the Threads list. A thread still working, or with a question
      waiting on the owner, stays open. */
  /** A push notification to the owner's devices from any agent (or its subagents, which share its tools):
      "the build finished", "the render is done". Tapping it opens the agent's thread. The usual
      notification settings apply (quiet hours hold it until morning unless urgent). At most
      NOTIFY_PER_HOUR per agent, so a loop can't flood their phone. */
  const notifyTimes = new Map<string, number[]>();
  const NOTIFY_PER_HOUR = 6;
  async function notifyOwner(c: Ctx, b: Record<string, any>): Promise<Response> {
    const text = clip(b.text, 200);
    if (!text) return fail(400, "Give the notification text, e.g. \"The build finished: all tests pass\".");
    const k = `${c.p.id}/${c.a.id}`, t = now();
    const recent = (notifyTimes.get(k) ?? []).filter(x => t - x < 3_600_000);
    if (recent.length >= NOTIFY_PER_HOUR) return fail(429, `You've sent ${NOTIFY_PER_HOUR} notifications in the last hour; that's the limit. Put the rest in your thread.`);
    recent.push(t); notifyTimes.set(k, recent);
    const title = clip(b.title, 60) || `${c.a.is_coordinator ? c.p.name : c.a.name}`;
    await host.notify({ kind: b.urgent === true ? "agent-waiting" : "job-finished", title, body: text,
      url: `/#/builder/${encodeURIComponent(c.p.id)}${c.a.is_coordinator ? "" : "/" + encodeURIComponent(c.a.id)}`, dedupeKey: `agent-note:${k}:${t}` });
    store.addMessage({ thread: threadOf(c.p.id, c.a.id), role: "system", kind: "status", text: `Notified the owner: ${title} · ${text}` });
    return ok("Sent to the owner's devices (held until morning during quiet hours unless urgent).");
  }

  async function closeThread(c: Ctx, b: Record<string, any>): Promise<Response> {
    if (!c.a.is_coordinator) return fail(403, "Only the coordinator closes threads.");
    const t = store.findAgent(c.p.id, String(b.thread ?? ""));
    if (!t || t.is_coordinator) return fail(404, "No such thread (give its id or name; the coordinator can't be closed).");
    if (t.status === "stopped") return ok(`${t.name} is already closed.`);
    if (t.status === "working") return fail(409, `${t.name} is still working. Wait for its report, then close it.`);
    if (store.openQuestions(threadOf(c.p.id, t.id)).length) return fail(409, `${t.name} has a question waiting on the owner; leave it open until they answer.`);
    store.setAgent(c.p.id, t.id, { status: "stopped" }); runtime.abort(c.p.id, t.id);
    const why = clip(b.note, 200);
    store.addMessage({ thread: threadOf(c.p.id, t.id), role: "system", kind: "status", text: `Closed by the coordinator${why ? ": " + why : ""}. Reopen it from Threads to carry on.` });
    store.addMessage({ thread: threadOf(c.p.id), role: "system", kind: "status", text: `Closed ${t.name}`, meta: { closed: t.id } });
    return ok(`Closed ${t.name}. Its history stays; the owner can reopen it.`);
  }

  async function openThread(c: Ctx, b: Record<string, any>): Promise<Response> {
    if (!c.a.is_coordinator) return fail(403, "Only the coordinator opens threads; ask it with report_to_coordinator.");
    const name = clip(b.name, 60); if (!name) return fail(400, "Give the thread a short name.");
    const live = store.agents(c.p.id).filter(x => !x.is_coordinator && x.status !== "stopped").length;
    if (live >= MAX_THREADS) return fail(400, `This project already has ${live} open threads (the most is ${MAX_THREADS}). Finish or reuse one, or ask the owner to close one.`);
    const model = isModel(b.model) ? b.model : undefined;
    const task = clip(b.task, 2000);
    const a = store.addAgent({ project: c.p.id, name, role: clip(b.role, 140), task: task.slice(0, 500), model, permission_mode: c.a.permission_mode ?? DEFAULT_MODE });
    store.addMessage({ thread: threadOf(c.p.id), role: "system", text: `Opened ${a.name}`, kind: "status", meta: { opened: a.id } });
    if (task) {
      store.addMessage({ thread: threadOf(c.p.id, a.id), role: "agent", author: COORDINATOR, text: task, engine: "claude", meta: { relay: { from: COORDINATOR, to: a.id }, hops: c.hops + 1 } });
      runtime.wake(c.p.id, a.id);
    }
    return ok(`Opened ${a.name} (id ${a.id}, ${a.model}). ${task ? "It is starting on the task and will report back to you." : "It waits for instructions from the owner or you (send_to_agent)."}`);
  }

  /** A file the agent made for the owner to look at: a card in its thread the first time, a new version after. */
  function shareArtifact(c: Ctx, b: Record<string, any>): Response {
    const madeBy = clip(b.made_by, 40) || null;
    const r = arts.share({
      project: c.p.id, roots: [...new Set([c.p.workdir, c.p.dir])], cwd: c.p.workdir, path: clip(b.path, 500), title: clip(b.title, 80),
      kind: b.kind, note: clip(b.note, 140), agent: c.a.id, made_by: madeBy,
    });
    if (!r.ok) return fail(400, r.error);
    const { artifact: x, version: v } = r;
    if (r.unchanged) return ok(`"${x.title}" hasn't changed since v${v.n}, so there's no new version.`);
    const card = { id: x.id, v: v.n, title: x.title, kind: x.kind, path: x.path, made_by: v.made_by, note: v.note };
    if (r.isNew) store.addMessage({ thread: threadOf(c.p.id, c.a.id), role: "agent", author: c.a.id, text: x.title, engine: "claude", kind: "file", meta: { artifact: card } });
    else store.addMessage({ thread: threadOf(c.p.id, c.a.id), role: "system", author: c.a.id, text: `Updated ${x.title} to v${v.n}`, kind: "status", meta: { artifact_update: card } });
    return ok(r.isNew ? `Shared "${x.title}". The owner sees a card in your thread and opens it beside the chat. Share the same file again to add a version.`
      : `Shared "${x.title}" as v${v.n}. The owner sees the new version; the older ones stay.`);
  }

  async function proposeMerge(c: Ctx, b: Record<string, any>): Promise<Response> {
    if (c.p.kind !== "self-app") return fail(400, "Only this app's own project ships through a merge card.");
    const branch = clip(b.branch, 80);
    if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,80}$/.test(branch) || branch === "main") return fail(400, "Give the branch name (not main).");
    const title = `Merge ${branch} and restart the hub?`;
    const item = await host.boardCreate({ from_sector: "builder", to_sector: "builder", title: `This app: ${title}`, body: clip(b.summary, 500), status: "waiting_owner", project: c.p.id });
    store.addMessage({ thread: threadOf(c.p.id), role: "agent", author: c.a.id, text: title, engine: "claude", kind: "proposal", meta: { type: "merge", branch, summary: clip(b.summary, 500), state: "pending", board_id: item?.id ?? null } });
    return ok("Proposed. Only the owner's tap merges and restarts; you'll be told how it went. End your turn.");
  }

  // ---------------------------------------------------------------- proposals and questions (the owner's taps)
  async function settleProposal(m: Msg, state: string, extra: Record<string, unknown> = {}) {
    store.setMeta(m.id, { state, ...extra });
    const bid = Number(m.meta?.board_id);
    if (bid) await host.boardUpdate(bid, { status: state === "merging" ? "working" : "done" });
  }
  const deliver = (project: string, text: string) => store.addMessage({ thread: threadOf(project), role: "system", text, kind: "status", meta: { deliver: true } });

  async function approve(m: Msg, body: Record<string, any>): Promise<Response> {
    const t = parseThread(m.thread)!;
    const p = store.project(t.project)!;
    if (m.meta?.type === "helpers") {
      const edited = Array.isArray(body.helpers) ? body.helpers : m.meta.helpers;
      const list = (edited as any[]).slice(0, 4).map(h => ({ name: clip(h?.name, 30), role: clip(h?.role, 140), task: clip(h?.task, 600) })).filter(h => h.name && h.task);
      if (!list.length) return fail(400, "no_helpers");
      const made = list.map(h => store.addAgent({ project: p.id, name: h.name, role: h.role, task: h.task }));
      await settleProposal(m, "approved", { helpers: list, created: made.map(a => a.id) });
      store.addMessage({ thread: m.thread, role: "system", text: `Added ${made.map(a => a.name).join(", ")}.`, kind: "status" });
      deliver(p.id, `The owner approved ${made.map(a => `${a.name} (${a.id})`).join(", ")}. They are starting on the tasks you gave them.`);
      for (const [i, a] of made.entries()) {
        store.addMessage({ thread: threadOf(p.id, a.id), role: "agent", author: COORDINATOR, text: list[i]!.task, engine: "claude", meta: { relay: { from: COORDINATOR, to: a.id }, hops: 1 } });
        runtime.wake(p.id, a.id);
      }
      return json({ ok: true, state: "approved", created: made.map(a => a.id) });
    }
    if (m.meta?.type === "merge") {
      const branch = String(m.meta.branch);
      await settleProposal(m, "merging");
      void (async () => {
        const r = await mergeBranch({ repo: p.dir, exec, testCmd }, branch);
        store.setMeta(m.id, { state: r.ok ? "merged" : "failed", detail: r.detail, commit: r.commit ?? null });
        const bid = Number(m.meta?.board_id); if (bid) await host.boardUpdate(bid, { status: "done" });
        store.addMessage({ thread: m.thread, role: "system", text: r.ok ? `${r.detail} Restarting the hub now.` : r.detail, kind: "status" });
        deliver(p.id, r.ok ? `The owner approved the merge. ${r.detail} The hub is restarting.` : `The owner approved the merge of ${branch}, but it did not go through: ${r.detail}`);
        if (r.ok) restart(); else runtime.wake(p.id, COORDINATOR);
        if (r.ok && !background) runtime.wake(p.id, COORDINATOR);
      })().catch(e => log(`builder merge: ${e}`));
      return json({ ok: true, state: "merging" });
    }
    return fail(400, "unknown_proposal");
  }

  async function decline(m: Msg, body: Record<string, any>): Promise<Response> {
    const t = parseThread(m.thread)!;
    await settleProposal(m, "declined");
    const why = clip(body.reason, 300);
    deliver(t.project, `The owner declined: ${m.text}${why ? " They said: " + why : ""}`);
    runtime.wake(t.project, COORDINATOR);
    return json({ ok: true, state: "declined" });
  }

  // ---------------------------------------------------------------- board polling (items for Builder tagged with a project)
  async function pollBoard() {
    for (const it of await host.boardList({ to: "builder", status: "new" })) {
      if (!it.project || !store.project(it.project) || it.from_sector === "builder") continue;
      await host.boardUpdate(it.id, { status: "working" });
      deliver(it.project, `Board item from ${it.from_sector}: ${it.title}\n${it.body ?? ""}`.trim());
      runtime.wake(it.project, COORDINATOR);
    }
  }

  // ---------------------------------------------------------------- HTTP
  async function readBody(req: Request): Promise<Record<string, any> | Response> {
    const bad = checkPost(req); if (bad) return bad;
    const text = await req.text();
    if (text.length > 8 * 1024) return fail(413, "too_large");
    try { const v = JSON.parse(text || "{}"); return v && typeof v === "object" && !Array.isArray(v) ? v : fail(400, "bad_json"); } catch { return fail(400, "bad_json"); }
  }

  async function route(req: Request): Promise<Response | null> {
    const url = new URL(req.url);
    const path = url.pathname;
    if (!path.startsWith("/api/builder/")) return null;
    const badHost = checkHost(req, allowedHosts); if (badHost) return badHost;
    const seg = path.slice("/api/builder/".length).split("/").map(decodeURIComponent);
    const m = req.method;
    const body = async () => (m === "GET" ? {} : await readBody(req));
    const proj = (id: string | undefined) => (id ? store.project(id) : null);

    if (m === "GET" && seg[0] === "overview") {
      const dayStart = Math.floor(now() / 86_400_000) * 86_400_000;
      const s = await host.settings();
      const projects = store.projects().map(projectView);
      return json({
        projects, paused: s.claude_paused, runs_today: store.runsSince(dayStart),
        decisions: projects.flatMap(p => p.waiting.map(w => ({ project: p.id, projectName: p.name, agent: w.agent, agentName: w.agentName, text: w.text, msg: w.id }))),
      });
    }
    if (seg[0] === "projects" && seg.length === 1) {
      if (m === "GET") return json({ projects: store.projects(url.searchParams.get("archived") === "1").map(projectView) });
      if (m === "POST") {
        const b = await body(); if (b instanceof Response) return b;
        const name = clip(b.name, 60); if (!name) return fail(400, "name_required");
        const folder = clip(b.folder, 60) || slug(name);
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/.test(folder) || folder.includes("..")) return fail(400, "bad_folder");
        let id = slug(name) || "project"; if (id === "sector") id = "sector-project"; const base = id; let n = 2;
        while (store.project(id)) id = `${base}-${n++}`;
        const dir = join(projectsRoot, folder);
        try { mkdirSync(dir, { recursive: true }); } catch (e) { return fail(500, "folder_failed"); }
        store.addProject({ id, name, dir, workdir: dir, kind: "normal", description: clip(b.description, 300), instructions: clip(b.instructions, 2000) });
        store.addAgent({ project: id, name: "Coordinator", role: "Plans the work and keeps the team on track", coordinator: true });
        return json(projectView(store.project(id)!), 201);
      }
    }
    if (seg[0] === "projects" && seg[1]) {
      const p = proj(seg[1]); if (!p) return fail(404, "not_found");
      const sub = seg[2];
      if (!sub) {
        if (m === "GET") return json(projectView(p));
        if (m === "PATCH") {
          const b = await body(); if (b instanceof Response) return b;
          const f: Record<string, string> = {};
          if (b.name !== undefined) f.name = clip(b.name, 60) || p.name;
          if (b.description !== undefined) f.description = clip(b.description, 300);
          if (b.instructions !== undefined && p.kind !== "self-app") f.instructions = clip(b.instructions, 2000);
          if (b.instructions !== undefined && p.kind === "self-app") f.instructions = clip(b.instructions, 2000) + (clip(b.instructions, 2000).includes(APP_RULES_MARK) ? "" : "\n\n" + appRules(p.dir, p.workdir)); // its safety rules stay
          if (b.status === "active" || b.status === "archived") f.status = b.status;
          return json(projectView(store.patchProject(p.id, f)!));
        }
      }
      if (sub === "thread" && m === "GET") {
        const agent = url.searchParams.get("agent") || COORDINATOR;
        const a = store.agent(p.id, agent); if (!a) return fail(404, "unknown_agent");
        const before = Number(url.searchParams.get("before")) || undefined;
        const limit = Math.min(Number(url.searchParams.get("limit")) || 60, 200);
        const messages = store.thread(threadOf(p.id, agent), { before, limit });
        // The coordinator's chat also shows the team's chatter between other agents, folded in the UI.
        const feed = agent === COORDINATOR
          ? store.relays(p.id).filter(r => r.thread !== threadOf(p.id) && (!messages.length || r.id > messages[0]!.id) && (!before || r.id < before))
          : [];
        return json({ messages, feed: feed.map(r => ({ ...r, thread: r.thread })), agent: agentView(p, a) });
      }
      if (sub === "message" && m === "POST") {
        const b = await body(); if (b instanceof Response) return b;
        const a = store.agent(p.id, clip(b.agent, 40) || COORDINATOR); if (!a || a.status === "stopped") return fail(404, "unknown_agent");
        const text = clip(b.text, 4000); if (!text) return fail(400, "text_required");
        const msg = store.addMessage({ thread: threadOf(p.id, a.id), role: "owner", text, via: b.via === "voice" ? "voice" : "typed" });
        if (b.wake !== false) await onOwnerMessage(msg.thread, msg);
        return json(msg, 201);
      }
      if (sub === "agents" && !seg[3] && m === "POST") {
        const b = await body(); if (b instanceof Response) return b;
        const name = clip(b.name, 60); if (!name) return fail(400, "name_required");
        if (store.agents(p.id).filter(x => !x.is_coordinator && x.status !== "stopped").length >= MAX_THREADS) return fail(400, "team_full");
        const task = clip(b.task, 4000);
        const a = store.addAgent({ project: p.id, name, role: clip(b.role, 140), task: task.slice(0, 600), ...(isModel(b.model) ? { model: b.model } : {}), ...(isEffort(b.effort) ? { effort: b.effort } : {}), ...(isMode(b.permission_mode) ? { permission_mode: b.permission_mode } : {}) });
        // The owner's own thread: the same marker the coordinator's threads get, and a note the coordinator reads next time it runs.
        store.addMessage({ thread: threadOf(p.id), role: "system", text: `You opened ${a.name}`, kind: "status", meta: { opened: a.id, by: "owner" } });
        store.addMessage({ thread: threadOf(p.id), role: "system", kind: "status", meta: { deliver: true, quiet: true },
          text: `The owner opened a thread themselves: ${a.name} (id ${a.id}).${task ? " They asked it: " + task.slice(0, 600) : " It waits for their instructions."}` });
        if (task) {
          store.addMessage({ thread: threadOf(p.id, a.id), role: "owner", text: task, via: "typed" });
          runtime.wake(p.id, a.id);
        }
        return json(agentView(p, a), 201);
      }
      if (sub === "agents" && seg[3] && m === "PATCH") {
        const b = await body(); if (b instanceof Response) return b;
        const a = store.agent(p.id, seg[3]); if (!a) return fail(404, "unknown_agent");
        if (isModel(b.model)) store.setAgent(p.id, a.id, { model: b.model });
        if (b.name !== undefined) { const n = clip(b.name, 60); if (n) store.setAgent(p.id, a.id, { name: n }); else if (a.is_coordinator) store.setAgent(p.id, a.id, { name: "Coordinator" }); }
        if (b.icon !== undefined) {
          if (b.icon === null || b.icon === "") store.setAgent(p.id, a.id, { icon: null });
          else { const ic = cleanIcon(b.icon); if (!ic) return fail(400, "bad_icon"); store.setAgent(p.id, a.id, { icon: ic }); }
        }
        if (b.effort === null || isEffort(b.effort)) store.setAgent(p.id, a.id, { effort: b.effort });
        if (b.permission_mode !== undefined) { if (!isMode(b.permission_mode)) return fail(400, "unknown permission mode"); store.setAgent(p.id, a.id, { permission_mode: b.permission_mode }); }
        const st = b.status;
        const team = a.is_coordinator && st === "paused" || a.is_coordinator && st === "idle" ? store.agents(p.id).filter(x => x.status !== "stopped") : [a];
        if (st === "paused") for (const x of team) { store.setAgent(p.id, x.id, { status: "paused" }); runtime.abort(p.id, x.id); }
        else if (st === "idle" && a.status === "stopped") {
          // Reopening a closed thread: it keeps its history and its Claude session.
          if (store.agents(p.id).filter(x => !x.is_coordinator && x.status !== "stopped").length >= MAX_THREADS) return fail(400, "team_full");
          store.setAgent(p.id, a.id, { status: "idle" });
        }
        else if (st === "idle") { for (const x of team) if (x.status === "paused") store.setAgent(p.id, x.id, { status: "idle" }); runtime.wakeAll(); }
        else if (st === "stopped") {
          if (a.is_coordinator) return fail(400, "The coordinator can't be stopped; pause it or archive the project.");
          store.setAgent(p.id, a.id, { status: "stopped" }); runtime.abort(p.id, a.id);
        }
        return json(agentView(p, store.agent(p.id, a.id)!));
      }
      if (sub === "tasks") {
        if (m === "GET") return json({ tasks: (await host.tasks(p.id)).map(t => ({ ...t, owner: t.kind })) });
        if (m === "POST") {
          const b = await body(); if (b instanceof Response) return b;
          const title = clip(b.title, 200); if (!title) return fail(400, "title_required");
          const t = await host.taskAdd(p.id, { title, note: clip(b.note, 500), owner: clip(b.owner, 40) || undefined, due_date: clip(b.due_date, 10) || undefined });
          return t ? json(t, 201) : fail(502, "task_failed");
        }
      }
      if (sub === "tasks" && seg[3] && m === "PATCH") {
        const b = await body(); if (b instanceof Response) return b;
        const id = Number(seg[3]);
        if (!(await host.tasks(p.id)).some(t => t.id === id)) return fail(404, "not_found");
        if (b.status !== "open" && b.status !== "done") return fail(400, "bad_status");
        await host.taskPatch(id, { status: b.status, ...(b.title ? { title: clip(b.title, 200) } : {}) });
        return json({ ok: true });
      }
      if (sub === "feed" && m === "GET") return json({ messages: store.relays(p.id, { limit: 60 }) });
      if (sub === "files" && m === "GET") return json({ files: await host.files(p.id) });
      if (sub === "artifacts" && m === "GET") {
        const url0 = (x: { id: number }, n: number, file: string) => `/api/builder/projects/${encodeURIComponent(p.id)}/artifacts/${x.id}/v/${n}/${encodeURIComponent(file)}`;
        const view = (x: ReturnType<typeof arts.list>[number]) => ({
          id: x.id, title: x.title, kind: x.kind, path: x.path, agent: x.agent, made_by: x.made_by, created_at: x.created_at, updated_at: x.updated_at,
          versions: x.versions.map(v => ({ n: v.n, note: v.note, size: v.size, agent: v.agent, made_by: v.made_by, created_at: v.created_at, url: url0(x, v.n, v.file) })),
        });
        if (!seg[3]) return json({ artifacts: arts.list(p.id).map(view) });
        const id = Number(seg[3]);
        const x = Number.isInteger(id) ? arts.get(p.id, id) : null;
        if (!x) return fail(404, "not_found");
        if (!seg[4]) return json(view({ ...x, versions: arts.versions(x.id) }));
        const v = seg[4] === "v" && /^\d+$/.test(seg[5] ?? "") ? arts.version(x.id, Number(seg[5])) : null;
        if (!v) return fail(404, "not_found");
        let bytes: Uint8Array;
        try { bytes = new Uint8Array(readFileSync(arts.fileOf(x, v))); } catch { return fail(404, "gone"); }
        return new Response(bytes, { headers: artifactHeaders(x.kind, v.file, url.searchParams.get("download") === "1", hubAncestors(req)) });
      }
      if (sub === "notebook" && m === "GET") {
        // The owner's notes for this project: ~/notebook/projects/<id>/*.md, read-only.
        const dir = join(notebookDir, "projects", p.id);
        const name = url.searchParams.get("file");
        const okName = (n: string) => /^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,120}\.md$/.test(n);
        if (name !== null) {
          if (!okName(name)) return fail(400, "bad_name");
          try {
            const f = join(dir, name), st = statSync(f);
            if (!st.isFile() || st.size > 256 * 1024) return fail(404, "not_found");
            return json({ name, text: readFileSync(f, "utf8"), modified: st.mtimeMs });
          } catch { return fail(404, "not_found"); }
        }
        let files: { name: string; size: number; modified: number }[] = [];
        try {
          files = readdirSync(dir).filter(okName).slice(0, 200).flatMap(n => { try { const st = statSync(join(dir, n)); return st.isFile() ? [{ name: n, size: st.size, modified: st.mtimeMs }] : []; } catch { return []; } })
            .sort((x, y) => y.modified - x.modified);
        } catch {}
        return json({ dir: `${notebookDir.startsWith(home) ? "~" + notebookDir.slice(home.length) : notebookDir}/projects/${p.id}`, files });
      }
    }
    if (seg[0] === "proposals" && seg[1] && (seg[2] === "approve" || seg[2] === "decline") && m === "POST") {
      const b = await body(); if (b instanceof Response) return b;
      const msg = store.message(Number(seg[1]));
      if (!msg || msg.kind !== "proposal" || !parseThread(msg.thread)) return fail(404, "not_found");
      if (msg.meta?.state !== "pending") return fail(409, "already_" + msg.meta?.state);
      return seg[2] === "approve" ? approve(msg, b) : decline(msg, b);
    }
    if (seg[0] === "permissions" && seg[1] && m === "POST") {
      const b = await body(); if (b instanceof Response) return b;
      const q = store.message(Number(seg[1]));
      if (!q || q.kind !== "question" || !q.meta?.permission || !parseThread(q.thread)) return fail(404, "not_found");
      if (q.meta?.answered) return fail(409, "already_answered");
      return answerPermission(q, b);
    }
    if (seg[0] === "questions" && seg[1] && seg[2] === "answer" && m === "POST") {
      const b = await body(); if (b instanceof Response) return b;
      const q = store.message(Number(seg[1]));
      if (!q || q.kind !== "question" || !parseThread(q.thread)) return fail(404, "not_found");
      if (q.meta?.answered) return fail(409, "already_answered");
      const text = clip(b.text, 2000); if (!text) return fail(400, "text_required");
      if (q.meta?.permission) store.setMeta(q.id, { decision: "deny", typed: 1 });
      await resolveQuestion(q, text);
      const reply = store.addMessage({ thread: q.thread, role: "owner", text, via: b.via === "voice" ? "voice" : "typed", meta: { reply_to: q.id } });
      await onOwnerMessage(q.thread, reply);
      return json({ ok: true, message: reply });
    }
    if (seg[0] === "agent" && seg[1] && m === "POST") {
      const b = await body(); if (b instanceof Response) return b;
      return agentTool(seg[1], b);
    }
    return fail(404, "not_found");
  }

  // Core's thread API: The owner's messages to a Builder thread wake that agent.
  const inner = app.handle;
  app.handle = async (req: Request) => {
    const r = await route(req);
    if (r) return r;
    const u = new URL(req.url);
    const wakeMatch = req.method === "POST" ? /^\/api\/threads\/([^/]+)\/messages$/.exec(u.pathname) : null;
    const thread = wakeMatch ? decodeURIComponent(wakeMatch[1]!) : null;
    if (!thread || !parseThread(thread)) return inner(req);
    const sent = await req.clone().json().catch(() => ({}));
    const res = await inner(req);
    if (res.ok && sent?.wake !== false && sent?.role !== "agent") {
      const msg = await res.clone().json().catch(() => null);
      if (msg?.id) await onOwnerMessage(thread, { id: msg.id, role: msg.role ?? "owner" });
    }
    return res;
  };

  recoverInterrupted(store, now());
  let poller: ReturnType<typeof setInterval> | null = null;
  if (background) {
    runtime.wakeAll();
    poller = setInterval(() => { pollBoard().catch(e => log(`builder board: ${e}`)); }, 30_000);
    (poller as any).unref?.();
  }

  return {
    store, runtime, host, pollBoard, onOwnerMessage, route, artifacts: arts,
    /** For Drop: where a project's files go (registerDrop(app, db, { projectDir: builder.projectDir })). */
    projectDir: (id: string): string | null => store.project(id)?.dir ?? null,
    close() { runtime.stop(); if (poller) clearInterval(poller); },
  };
}

export { tools as agentTools } from "./mcp-tools";
