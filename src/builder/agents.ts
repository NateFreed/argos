// Running agents. Each agent is a resumable Claude Code session (runClaude from src/claude/run.ts)
// that starts in the project folder and wakes only on: The owner's messages in its thread, messages
// from its own project's agents, and board items for Builder tagged with its project.
//
// Inbox = messages in the agent's thread after its `cursor`, so nothing is lost when Claude is
// paused, Claude's plan limit is used up or the hub restarts. One run at a time per agent; a message
// that arrives mid-run is picked up by the next run. Agent-to-agent messages carry a hop count
// (the owner's message = 0) and are refused past MAX_HOPS, so two agents can't ping-pong forever.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { limitedUntil, limitWait, limitWhen, noteLimit } from "../claude/limit";
import type { Host } from "./host";
import { COORD_RUN_MINUTES, MAX_HOPS, systemPrompt, VOICE_NOTE, wakePrompt } from "./prompts";
import { threadOf, type Agent, type Effort, type Model, type PermissionMode, type Project, type Store } from "./store";
import { DEFAULT_MODE, modeAsks } from "../claude/modes";
import { CLAUDE_MISSING } from "../claude/run";

export type RunOpts = {
  sector?: string; what?: string; env?: Record<string, string>;
  cwd: string; prompt: string; sessionId?: string;
  model: Model; effort?: Effort;
  permissionMode: "default" | PermissionMode;
  permissionPromptTool?: string;
  allowedTools?: string[]; disallowedTools?: string[];
  mcpConfig?: string; appendSystemPrompt?: string; timeoutMs?: number; signal?: AbortSignal;
  onEvent?: (e: RunEvent) => void;
};
export type Todo = { id?: string; text: string; status: "pending" | "in_progress" | "completed" };
/** What the runner streams (src/claude/run.ts ClaudeEvent). */
export type RunEvent = { type: "text" | "tool" | "done" | "error" | "todos" | "compact" | "limits" | "context"; text?: string; name?: string; todos?: Todo[]; trigger?: string; preTokens?: number;
  limits?: Record<string, { used: number; resetsAt: number | null }>; context?: { tokens: number; window?: number; model?: string } };
export type RunResult = { sessionId: string; text: string; ok: boolean; error?: string; costUsd?: number };
export type RunFn = (o: RunOpts) => Promise<RunResult>;

/** Loaded on first use: src/claude/run.ts belongs to v1-leads and may not exist yet. */
export const defaultRun: RunFn = async o => {
  const spec = "../claude/run";
  const m = await import(spec);
  return m.runClaude(o);
};

/** Extra guard rails for this app's own project, on top of its instructions (deny rules hold even in bypass mode). */
export const SELF_APP_DENY = ["Bash(systemctl:*)", "Bash(sudo:*)", "Bash(pkill:*)", "Bash(kill:*)", "Bash(git push:*)"];
/** Answers permission prompts for modes that ask: an Allow card in the agent's thread (see index.ts). */
export const PERMISSION_TOOL = "mcp__hub__permission_prompt";

/** The permission flags for one agent's run. Bypass (the default) runs exactly as before. The other
    modes may ask, so the hub's prompt tool answers, and the agent's own hub tools never ask. This app's own
    project's deny rules apply in every mode. */
/** Coordinators hand work to threads and stay available to the owner: no Claude subagents,
    workflows or monitors inside a coordinator run, which would hold it open. Background jobs are off too
    (COORD_ENV), and the run stops after COORD_RUN_MINUTES. */
export const COORD_DENY = ["Agent", "Task", "Workflow", "Monitor"];
export const COORD_ENV = { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" };

export function permissionOpts(agent: Pick<Agent, "permission_mode"> & { is_coordinator?: number | boolean }, proj: Pick<Project, "kind">): Pick<RunOpts, "permissionMode" | "permissionPromptTool" | "allowedTools" | "disallowedTools"> {
  const mode = agent.permission_mode ?? DEFAULT_MODE;
  const deny = [...(proj.kind === "self-app" ? SELF_APP_DENY : []), ...(agent.is_coordinator ? COORD_DENY : [])];
  return {
    permissionMode: mode,
    ...(modeAsks(mode) ? { permissionPromptTool: PERMISSION_TOOL, allowedTools: ["mcp__hub"] } : {}),
    disallowedTools: deny.length ? deny : undefined,
  };
}

export type RuntimeDeps = {
  store: Store; host: Host; run: RunFn; now: () => number; tz: string; log: (m: string) => void;
  /** Where per-agent MCP configs are written. */
  mcpDir: string; path: string; hubUrl: string; mcpScript: string; mcpCommand: string;
  runTimeoutMs?: number; retryMs?: number; maxHops?: number;
  /** Extra lines for every agent's instructions (e.g. where a shared library lives). */
  notes?: () => string[];
  /** How long a coordinator run may take (default COORD_RUN_MINUTES). */
  coordRunMs?: number;
  /** Is Claude Code installed? false: agents don't run, and their threads say why. Default: always. */
  claudeReady?: () => boolean;
};

type Live = { hops: number; abort: AbortController; startedAt: number; activity: string; todos: Todo[] | null };
export type VoiceAnswer = { ok: true; text: string } | { ok: false; reason: "blocked" | "busy" | "timeout" | "failed"; error: string };
/** How long the owner's voice question waits for the answer. The run itself carries on past it. */
export const VOICE_WAIT_MS = 3 * 60_000;
const key = (p: string, a: string) => `${p}/${a}`;

export class Runtime {
  readonly live = new Map<string, Live>();
  private dirty = new Set<string>();
  private blocked = new Map<string, string>();
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private inflight = new Set<Promise<void>>();
  /** Voice questions waiting for an agent's answer: the message id they wait on, and how to answer. */
  private voice = new Map<string, { msgId: number; answer: (r: VoiceAnswer) => void }>();
  stopped = false;
  constructor(private d: RuntimeDeps) {}

  get maxHops() { return this.d.maxHops ?? MAX_HOPS; }
  isRunning(p: string, a: string) { return this.live.has(key(p, a)); }
  activity(p: string, a: string) { return this.live.get(key(p, a))?.activity ?? ""; }
  /** The to-do list of the run in progress, if the agent keeps one. */
  todos(p: string, a: string) { return this.live.get(key(p, a))?.todos ?? null; }
  /** The hop count of the run an agent is in the middle of (0 when it isn't running). */
  hopsOf(p: string, a: string) { return this.live.get(key(p, a))?.hops ?? 0; }

  /** Resolves when every started run (and the runs they trigger) has finished. For tests and shutdown. */
  async idle(): Promise<void> { while (this.inflight.size) await Promise.all([...this.inflight]); }
  stop() { this.stopped = true; for (const t of this.timers) clearTimeout(t); for (const l of this.live.values()) l.abort.abort(); }
  abort(p: string, a: string) { this.live.get(key(p, a))?.abort.abort(); }

  wake(project: string, agent: string): void {
    if (this.stopped) return;
    const p = this.drain(project, agent).catch(e => this.d.log(`builder drain ${project}/${agent}: ${e}`));
    this.inflight.add(p);
    p.finally(() => this.inflight.delete(p));
  }

  /** The owner talking to an agent by voice (the Talk sheet on a project): their words go into its thread
      and wake it now, and this resolves with its answer, which is read aloud. Same pause, cap and
      one-run-at-a-time rules as typing; a run already going finishes first. If the answer takes
      longer than waitMs, the run carries on and its answer lands in the thread as usual. */
  async askByVoice(project: string, agentId: string, text: string, signal: AbortSignal, waitMs = VOICE_WAIT_MS): Promise<VoiceAnswer> {
    const { store, host, now } = this.d;
    const proj = store.project(project), agent = store.agent(project, agentId);
    if (!proj || !agent || proj.status !== "active" || agent.status === "stopped") return { ok: false, reason: "failed", error: "That thread isn't open on this project." };
    const k = key(project, agentId);
    if (this.voice.has(k)) return { ok: false, reason: "busy", error: `${agent.name} is still answering your last question.` };
    const msg = store.addMessage({ thread: threadOf(project, agentId), role: "owner", text, via: "voice" });
    if (agent.status === "paused") return { ok: false, reason: "blocked", error: `${agent.name} is paused. Your message is saved in its thread.` };
    const settings = await host.settings();
    if (settings.claude_paused) return { ok: false, reason: "blocked", error: "Claude is paused in Settings. Your message is saved in the thread." };
    if (this.d.claudeReady && !this.d.claudeReady()) return { ok: false, reason: "blocked", error: `${CLAUDE_MISSING}. Your message is saved in the thread.` };
    const until = limitedUntil(now());
    if (until) {
      this.wake(project, agentId);   // waits for the reset, then answers in the thread
      return { ok: false, reason: "blocked", error: `Claude's plan limit is used up until ${limitWhen(until, now(), this.d.tz)}. Your message is saved, and ${agent.name} answers it in the thread then.` };
    }
    return new Promise<VoiceAnswer>(resolve => {
      let done = false;
      const answer = (r: VoiceAnswer) => {
        if (done) return;
        done = true; clearTimeout(timer); signal.removeEventListener("abort", onAbort);
        if (this.voice.get(k)?.msgId === msg.id) this.voice.delete(k);
        resolve(r);
      };
      const onAbort = () => answer({ ok: false, reason: "failed", error: "stopped" });
      const timer = setTimeout(() => answer({ ok: false, reason: "timeout", error: `${agent.name} is still working on it. The answer will be in the thread.` }), waitMs);
      (timer as any).unref?.();
      signal.addEventListener("abort", onAbort, { once: true });
      this.voice.set(k, { msgId: msg.id, answer });
      this.wake(project, agentId);
    });
  }

  /** Wake everyone with something waiting (start-up, and when Claude is unpaused). */
  wakeAll() { for (const a of this.d.store.allActiveAgents()) if (this.d.store.hasWork(a)) this.wake(a.project, a.id); }

  private block(a: Agent, reason: string, text: string, delayMs?: number) {
    const k = key(a.project, a.id);
    this.voice.get(k)?.answer({ ok: false, reason: "blocked", error: text });
    // After a hub restart the limit note may already be the thread's last word: don't repeat it.
    const said = reason === "limit" && this.d.store.thread(threadOf(a.project, a.id), { limit: 1 }).some(m => m.meta?.blocked === reason);
    if (this.blocked.get(k) !== reason) {
      this.blocked.set(k, reason);
      if (!said) this.d.store.addMessage({ thread: threadOf(a.project, a.id), role: "system", text, kind: "status", meta: { blocked: reason } });
    }
    const t = setTimeout(() => { this.timers.delete(t); this.wake(a.project, a.id); }, delayMs ?? this.d.retryMs ?? 60_000);
    (t as any).unref?.(); this.timers.add(t);
  }

  private async drain(project: string, agentId: string): Promise<void> {
    const { store, host, now } = this.d;
    const k = key(project, agentId);
    if (this.live.has(k)) { this.dirty.add(k); return; }
    const proj = store.project(project);
    const agent = store.agent(project, agentId);
    if (!proj || !agent || proj.status !== "active" || agent.status === "stopped" || agent.status === "paused") return;
    const inbox = store.inbox(agent);
    if (!inbox.some(m => !m.meta?.quiet)) return;     // quiet notes ride along with the next real wake

    const settings = await host.settings();
    if (settings.claude_paused) return this.block(agent, "paused", "Claude is paused in Settings, so this agent isn't running. Messages wait here.");
    if (this.d.claudeReady && !this.d.claudeReady()) return this.block(agent, "noclaude", `${CLAUDE_MISSING}, so this agent can't run. Install it and sign in (\`claude\`), or set HUB_CLAUDE_BIN, then restart the hub. Messages wait here.`);
    // Claude's plan limit is shared by every agent: wait for the reset, then carry on without a nudge.
    const until = limitedUntil(now());
    if (until) return this.block(agent, "limit", `Claude's plan limit is used up until ${limitWhen(until, now(), this.d.tz)}. ${agent.name} carries on then, on its own.`, limitWait(now()));
    if (!existsSync(proj.workdir)) {
      try { mkdirSync(proj.workdir, { recursive: true }); } catch {}
      if (!existsSync(proj.workdir)) return this.block(agent, "nodir", `The folder ${proj.workdir} doesn't exist.`);
    }
    this.blocked.delete(k);

    const hops = Math.max(0, ...inbox.map(m => Number(m.meta?.hops ?? 0)));
    const live: Live = { hops, abort: new AbortController(), startedAt: now(), activity: "Starting", todos: null };
    this.live.set(k, live);
    const runId = store.startRun(project, agentId, hops);
    store.setAgent(project, agentId, { status: "working", cursor: inbox[inbox.length - 1]!.id, last_run_at: now() });
    let ok = false, cost: number | undefined, error: string | undefined;
    // The owner is waiting by voice for this run's answer.
    const waiter = this.voice.get(k);
    const voiced = waiter && inbox.some(m => m.id === waiter.msgId) ? waiter : undefined;
    const note = voiced ? VOICE_NOTE : "";
    try {
      const team = store.agents(project);
      const first = !agent.session_id;
      const res = await this.once(proj, agent, team, wakePrompt(inbox, agent, team, first) + note, agent.session_id ?? undefined, live);
      ok = res.ok; cost = res.costUsd; error = res.error;
      let final = res;
      if (!res.ok && agent.session_id && /no conversation|session/i.test(res.error ?? "")) {
        // The saved session is gone: start a new one with a short recap instead of failing.
        const recap = store.thread(threadOf(project, agentId), { limit: 12 }).map(m => `[${m.role === "owner" ? "The owner" : m.author ?? m.role}] ${m.text}`).join("\n");
        final = await this.once(proj, agent, team, `Your earlier session could not be resumed. Recent thread:\n${recap}\n\n` + wakePrompt(inbox, agent, team, true) + note, undefined, live);
        ok = final.ok; cost = final.costUsd; error = final.error;
      }
      if (final.sessionId) store.setAgent(project, agentId, { session_id: final.sessionId });
      const text = (final.text ?? "").trim();
      const tdone = threadOf(project, agentId);
      const spoken = !!voiced && this.voice.get(k) === voiced;
      const todos = live.todos?.length ? { meta: { todos: live.todos } } : {};
      const limited = live.abort.signal.aborted ? 0 : noteLimit(final, now(), this.d.tz);
      if (ok && text) store.addMessage({ thread: tdone, role: "agent", author: agentId, text, engine: "claude", ...(spoken ? { via: "voice" as const } : {}), ...todos });
      else if (limited) {
        // The plan limit, not the task: hand the agent this run's messages again, with a note, and
        // the wake below holds it until the limit lifts.
        store.setAgent(project, agentId, { cursor: agent.cursor });
        store.addMessage({ thread: tdone, role: "system", kind: "status", meta: { deliver: true, quiet: true, limit: true },
          text: "Claude's plan limit stopped this run partway. Check where you got to (files, git status, your thread) and carry on with the task; don't redo finished steps." });
      }
      else if (!ok && !live.abort.signal.aborted && agent.is_coordinator && error === "timed out") {
        // A coordinator held up past its limit: say so, and tell it to hand the work to a thread.
        const mins = Math.max(1, Math.round((this.d.coordRunMs ?? COORD_RUN_MINUTES * 60_000) / 60_000));
        // Twice within half an hour: don't run it again on its own; it waits for the owner.
        const again = store.thread(tdone, { limit: 30 }).some(m => m.meta?.coord_timeout && m.meta?.deliver && now() - m.created_at < 30 * 60_000);
        store.addMessage({ thread: tdone, role: "system", kind: "status", meta: { coord_timeout: true },
          text: again ? `${agent.name} ran past the ${mins}-minute coordinator limit again, so the hub stopped it. It carries on when you message it.`
            : `${agent.name} worked for ${mins} minutes, longer than a coordinator should, so the hub stopped it to keep it free for you. It hands that work to a thread instead.` });
        store.addMessage({ thread: tdone, role: "system", kind: "status", meta: { deliver: true, quiet: again, coord_timeout: true },
          text: `Your last run went past the ${mins}-minute coordinator limit and was stopped. Check where you got to, then hand the rest to a thread (open_thread, or send_to_agent to one already open) instead of doing it yourself, and tell the owner in a sentence.` });
      }
      else if (!ok && !live.abort.signal.aborted) store.addMessage({ thread: tdone, role: "system", text: `${agent.name} stopped with an error: ${(error ?? "unknown").slice(0, 300)}`, kind: "status" });
      voiced?.answer(ok && text ? { ok: true, text }
        : limited ? { ok: false, reason: "blocked", error: `Claude's plan limit is used up until ${limitWhen(limited, now(), this.d.tz)}. ${agent.name} answers in the thread then.` }
        : { ok: false, reason: "failed", error: ok ? `${agent.name} finished without saying anything.` : `${agent.name} stopped with an error.` });
    } catch (e) {
      error = String((e as Error)?.message ?? e);
      voiced?.answer({ ok: false, reason: "failed", error: `${agent.name} couldn't start.` });
      store.addMessage({ thread: threadOf(project, agentId), role: "system", text: `${agent.name} couldn't start: ${error.slice(0, 300)}`, kind: "status" });
    } finally {
      this.live.delete(k);
      store.endRun(runId, ok, cost, error);
      const cur = store.agent(project, agentId);
      if (cur && cur.status === "working") store.setAgent(project, agentId, { status: "idle" });
      const secs = (now() - live.startedAt) / 1000;
      if (ok && secs >= 90 && !live.abort.signal.aborted)
        void host.notify({ kind: "job-finished", title: "Builder", body: `${agent.name} finished in ${proj.name}`, url: `/#/builder/${project}${agent.is_coordinator ? "" : "/" + agentId}`, dedupeKey: `run:${runId}` });
    }
    if (this.dirty.delete(k) || store.hasWork(store.agent(project, agentId)!)) this.wake(project, agentId);
  }

  private async once(proj: Project, agent: Agent, team: Agent[], prompt: string, sessionId: string | undefined, live: Live): Promise<RunResult> {
    const settings = await this.d.host.settings();
    const mcpConfig = this.mcpConfig(proj.id, agent.id, modeAsks(agent.permission_mode ?? DEFAULT_MODE));
    return this.d.run({
      cwd: proj.workdir, prompt, sessionId, model: agent.model, ...(agent.effort ? { effort: agent.effort } : {}),
      ...permissionOpts(agent, proj),
      mcpConfig, appendSystemPrompt: systemPrompt(proj, agent, team, settings.box_name, this.d.notes?.() ?? []),
      timeoutMs: agent.is_coordinator ? this.d.coordRunMs ?? COORD_RUN_MINUTES * 60_000 : this.d.runTimeoutMs ?? 30 * 60_000, signal: live.abort.signal,
      sector: "builder", what: `builder: ${proj.id}/${agent.id}`, env: { PATH: this.d.path, ...(agent.is_coordinator ? COORD_ENV : {}) },
      onEvent: e => {
        if (e.type === "tool" && e.name) { live.activity = e.name.replace(/^mcp__hub__/, ""); this.d.host.publish("builder", proj.id); }
        else if (e.type === "text") live.activity = "Writing";
        else if (e.type === "todos" && Array.isArray(e.todos)) { live.todos = e.todos.slice(0, 30); this.d.host.publish("builder", proj.id); }
        else if (e.type === "limits" && e.limits) {
          // The plan windows are the owner's, shared by every agent: keep whichever the latest run saw (merged, a run may report one).
          const cur = this.d.store.usage<Record<string, unknown>>("limits") ?? {};
          const { at: _at, ...old } = cur;
          this.d.store.setUsage("limits", { ...old, ...e.limits });
          this.d.host.publish("builder", proj.id);
        }
        else if (e.type === "context" && e.context) {
          this.d.store.setUsage(`ctx:${proj.id}/${agent.id}`, e.context);
          this.d.host.publish("builder", proj.id);
        }
        else if (e.type === "compact") {
          // Claude Code compacts on its own near the context limit; the thread shows where.
          this.d.store.addMessage({ thread: threadOf(proj.id, agent.id), role: "system", text: "Compacted · older messages summarized", kind: "status",
            meta: { compacted: { trigger: e.trigger ?? "auto", ...(e.preTokens !== undefined ? { pre_tokens: e.preTokens } : {}) } } });
        }
      },
    });
  }

  private mcpConfig(project: string, agent: string, asks: boolean): string {
    mkdirSync(this.d.mcpDir, { recursive: true, mode: 0o700 });
    const file = join(this.d.mcpDir, `${project}.${agent}.json`);
    writeFileSync(file, JSON.stringify({
      mcpServers: { hub: { command: this.d.mcpCommand, args: [this.d.mcpScript, "--sector", "builder"], env: { HUB_URL: this.d.hubUrl, HUB_BUILDER_PROJECT: project, HUB_BUILDER_AGENT: agent, ...(asks ? { HUB_BUILDER_ASKS: "1" } : {}) } } },
    }, null, 2), { mode: 0o600 });
    return file;
  }
}
