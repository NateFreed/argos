// The shared Claude Code runner (V1-CONTRACT "The Claude Code runner"). The sector leads and
// Builder's project agents both run through here: `claude -p` (HUB_CLAUDE_BIN, or `claude` on PATH)
// as the hub's own user (its Claude login), stream-json output, one engine_log row per run.
//
//   const r = await runClaude({ cwd, prompt, model: "sonnet", permissionMode: "default",
//     allowedTools: ["Read(//home/me/notebook/**)", "mcp__hub__thread_post"], mcpConfig, sessionId });
//   r.sessionId  // pass it back next time to resume the conversation
//
// What every run gets, whatever the caller asks:
// - The prompt goes on stdin, never argv, so it doesn't show in a process list.
// - A small environment (HOME, USER, PATH, LANG): none of the hub's own settings or secrets.
// - Only "project" settings by default (the cwd's CLAUDE.md, .claude/settings.json, skills), never
//   the user's own settings: those may say bypassPermissions or run interactive hooks.
// - Only the MCP servers in `mcpConfig` (--strict-mcp-config).
// - permissionMode "default" runs as dontAsk with --permission-prompts none: there is nobody to
//   answer a prompt, so anything not in allowedTools is refused rather than waiting.
// - Builder sessions pick their own mode (bypassPermissions, auto, acceptEdits, manual, plan). A mode
//   that asks needs someone to answer: permissionPromptTool names the MCP tool that does (it puts an
//   Allow card in front of the owner). Without one, prompts are refused (--permission-prompts none).
// - A timeout (10 minutes unless the caller says otherwise); the process is killed at the end.

import { accessSync, constants, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { logEngine } from "./engine-log";
import { isLimitError, limitResetAt } from "./limit";
import type { SessionMode } from "./modes";

export type ClaudeModel = "haiku" | "sonnet" | "opus" | "fable";
export type ClaudeEffort = "low" | "medium" | "high" | "xhigh" | "max";
/** "default" is the leads' dontAsk + allow-lists; the rest are Claude Code's own modes (src/claude/modes.ts). */
export type ClaudePermissionMode = "default" | SessionMode;
const MODE_ARG: Record<ClaudePermissionMode, string> = { default: "dontAsk", bypassPermissions: "bypassPermissions", auto: "auto", acceptEdits: "acceptEdits", manual: "manual", plan: "plan" };
export const EFFORTS: readonly ClaudeEffort[] = ["low", "medium", "high", "xhigh", "max"];
/** One step of the agent's own to-do list (TodoWrite, or TaskCreate/TaskUpdate). */
export type Todo = { id?: string; text: string; status: "pending" | "in_progress" | "completed" };
/** text/tool as they stream; todos: the whole list after each change; compact: the conversation was
    compacted (auto: Claude Code's own, near the context limit). */
export type ClaudeEvent = { type: "text" | "tool" | "done" | "error" | "todos" | "compact" | "limits" | "context"; text?: string; name?: string; todos?: Todo[]; trigger?: string; preTokens?: number;
  limits?: PlanLimits; context?: ContextUse };
/** Claude's plan windows as the CLI reports them (rate_limit_event): used is a 0..1 fraction, resetsAt epoch seconds. */
export type PlanLimit = { used: number; resetsAt: number | null };
export type PlanLimits = { five_hour?: PlanLimit; seven_day?: PlanLimit };
/** How full a session's context is: tokens in the last request (input + cache read + cache creation), and the model's window when known. */
export type ContextUse = { tokens: number; window?: number; model?: string };

export type RunOptions = {
  cwd: string;
  prompt: string;
  /** Resume this conversation. */
  sessionId?: string;
  model: ClaudeModel;
  /** --effort; omitted: the model's default. */
  effort?: ClaudeEffort;
  permissionMode: ClaudePermissionMode;
  /** --permission-prompt-tool (mcp__<server>__<tool>): who answers when the mode asks. Omitted: nobody, so asking means no. */
  permissionPromptTool?: string;
  allowedTools?: string[];
  disallowedTools?: string[];
  /** Path to an MCP config json (or the JSON itself). */
  mcpConfig?: string;
  appendSystemPrompt?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onEvent?: (e: ClaudeEvent) => void;

  // Beyond the contract, all optional:
  /** --tools: the built-in tools that exist at all ([] = none). Omitted: Claude Code's default set. */
  tools?: string[];
  /** --add-dir: more folders the file tools may use. */
  addDirs?: string[];
  /** --setting-sources. Default "project". */
  settingSources?: string;
  /** For engine_log. Default: <id> when cwd is under a sectors/<id>/ folder, else "builder". */
  sector?: string;
  /** For engine_log, e.g. "lead: The owner's message". Default "claude run". No message text here. */
  what?: string;
  /** More environment for the child (e.g. a PATH with bun for Builder agents). */
  env?: Record<string, string>;
  /** --max-budget-usd */
  maxBudgetUsd?: number;
  /** The claude binary, or a command + args (tests use a fake). Default findClaude(). */
  bin?: string | string[];
};

export type RunResult = {
  sessionId: string;
  text: string;
  ok: boolean;
  error?: string;
  costUsd?: number;
  /** Names of the tools called during the run, in order. */
  toolsUsed: string[];
  /** The run hit Claude's plan limit: when it lifts (ms). See limit.ts. */
  limitResetAt?: number;
};

export const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const MODELS: Record<ClaudeModel, string> = { haiku: "haiku", sonnet: "sonnet", opus: "opus", fable: "fable" };

/** What a run reports when Claude Code isn't installed (or HUB_CLAUDE_BIN points nowhere). */
export const CLAUDE_MISSING = "Claude Code isn't set up on this box";

const executable = (f: string) => {
  try { return statSync(f).isFile() && (accessSync(f, constants.X_OK), true); } catch { return false; }
};

/** The Claude Code binary as an absolute path, or null when it isn't installed. HUB_CLAUDE_BIN
    (default `claude`) is a path or a name looked up on PATH, then in the native installer's
    ~/.local/bin and the older ~/.claude/local (a systemd user unit's PATH often has neither). */
export function findClaude(env: Record<string, string | undefined> = process.env): string | null {
  const want = env.HUB_CLAUDE_BIN?.trim() || "claude";
  if (want.includes("/")) return executable(want) ? want : null;
  const home = env.HOME || homedir();
  const dirs = [...(env.PATH ?? "").split(":"), join(home, ".local", "bin"), join(home, ".claude", "local"), "/usr/local/bin", "/usr/bin"];
  for (const d of dirs) if (d && executable(join(d, want))) return join(d, want);
  return null;
}

/** The PATH a Claude run gets: the system's, plus the folder Claude Code lives in. */
export function childPath(bin: string): string {
  const base = ["/usr/local/bin", "/usr/bin", "/bin"];
  const own = bin.startsWith("/") ? dirname(bin) : null;
  return (own && !base.includes(own) ? [own, ...base] : base).join(":");
}

export function defaultBin(): string[] {
  return [findClaude() ?? (process.env.HUB_CLAUDE_BIN?.trim() || "claude")];
}

/** The argv for one run (exported for tests and for the report of what each sector runs with). */
export function claudeArgs(o: RunOptions): string[] {
  const bin = o.bin === undefined ? defaultBin() : Array.isArray(o.bin) ? o.bin : [o.bin];
  if (!MODELS[o.model]) throw new Error(`unknown model "${o.model}"`);
  if (!Object.hasOwn(MODE_ARG, o.permissionMode)) throw new Error(`unknown permission mode "${o.permissionMode}"`);
  if (o.permissionPromptTool !== undefined && !/^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+$/.test(o.permissionPromptTool)) throw new Error("bad permission prompt tool");
  const a = [
    ...bin, "-p",
    "--output-format", "stream-json", "--verbose",
    "--model", MODELS[o.model],
    "--permission-mode", MODE_ARG[o.permissionMode],
    ...(o.permissionPromptTool ? ["--permission-prompts", "host", "--permission-prompt-tool", o.permissionPromptTool] : ["--permission-prompts", "none"]),
    "--setting-sources", o.settingSources ?? "project",
    "--strict-mcp-config",
  ];
  if (o.effort) {
    if (!EFFORTS.includes(o.effort)) throw new Error(`unknown effort "${o.effort}"`);
    a.push("--effort", o.effort);
  }
  if (o.tools) a.push("--tools", o.tools.join(","));
  if (o.mcpConfig) a.push("--mcp-config", o.mcpConfig);
  if (o.allowedTools?.length) a.push("--allowedTools", ...o.allowedTools);
  if (o.disallowedTools?.length) a.push("--disallowedTools", ...o.disallowedTools);
  if (o.addDirs?.length) a.push("--add-dir", ...o.addDirs);
  if (o.maxBudgetUsd !== undefined) a.push("--max-budget-usd", String(o.maxBudgetUsd));
  if (o.appendSystemPrompt) a.push("--append-system-prompt", o.appendSystemPrompt);
  if (o.sessionId) {
    if (!/^[0-9a-f-]{8,64}$/i.test(o.sessionId)) throw new Error("bad session id");
    a.push("--resume", o.sessionId);
  }
  return a;
}

export function sectorFromCwd(cwd: string): string {
  const m = /\/sectors\/([a-z][a-z0-9-]{0,30})(?:\/|$)/.exec(cwd);
  return m ? m[1]! : "builder";
}

/** A change to the to-do list, as the tools say it. */
export type TodoOp =
  | { op: "set"; todos: Todo[] }
  | { op: "create"; useId: string; text: string }
  | { op: "update"; id: string; status?: Todo["status"]; text?: string; deleted?: boolean };

type Parsed =
  | { kind: "init"; sessionId: string }
  | { kind: "assistant"; texts: string[]; tools: string[]; usage?: { tokens: number; model?: string }; todoOps?: TodoOp[]; error?: string }
  | { kind: "results"; results: { useId: string; text: string }[] }
  | { kind: "compact"; trigger: string; preTokens?: number }
  | { kind: "limits"; limits: PlanLimits }
  | { kind: "result"; text: string; isError: boolean; sessionId?: string; costUsd?: number; subtype?: string; windows?: Record<string, number> }
  | null;

const TODO_STATUS = new Set(["pending", "in_progress", "completed"]);
const todoText = (v: unknown) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, 200) : "");
function todoOp(name: string, id: unknown, input: any): TodoOp | null {
  if (!input || typeof input !== "object") return null;
  if (name === "TodoWrite" && Array.isArray(input.todos)) {
    const todos = input.todos.slice(0, 30).map((t: any) => ({ text: todoText(t?.content ?? t?.subject), status: TODO_STATUS.has(t?.status) ? t.status : "pending" }))
      .filter((t: Todo) => t.text);
    return { op: "set", todos };
  }
  if (name === "TaskCreate" && typeof id === "string") { const text = todoText(input.subject ?? input.content); return text ? { op: "create", useId: id, text } : null; }
  if (name === "TaskUpdate" && (typeof input.taskId === "string" || typeof input.taskId === "number")) {
    return {
      op: "update", id: String(input.taskId),
      ...(TODO_STATUS.has(input.status) ? { status: input.status } : {}),
      ...(input.status === "deleted" ? { deleted: true } : {}),
      ...(todoText(input.subject) ? { text: todoText(input.subject) } : {}),
    };
  }
  return null;
}

/** One line of stream-json. */
export function parseStreamLine(line: string): Parsed {
  let m: any;
  try { m = JSON.parse(line); } catch { return null; }
  if (!m || typeof m !== "object") return null;
  if (m.type === "system" && m.subtype === "init" && typeof m.session_id === "string") return { kind: "init", sessionId: m.session_id };
  if (m.type === "assistant" && Array.isArray(m.message?.content)) {
    // Subagent chatter (parent_tool_use_id set) isn't the lead's own words.
    if (m.parent_tool_use_id) return null;
    const texts: string[] = [], tools: string[] = [], todoOps: TodoOp[] = [];
    for (const c of m.message.content) {
      if (c?.type === "text" && typeof c.text === "string" && c.text.trim()) texts.push(c.text);
      else if (c?.type === "tool_use" && typeof c.name === "string") {
        tools.push(c.name);
        const op = todoOp(c.name, c.id, c.input);
        if (op) todoOps.push(op);
      }
    }
    const u = m.message.usage;
    let usage: { tokens: number; model?: string } | undefined;
    if (u && typeof u === "object" && !(m.is_api_error_message || m.error)) {
      const n = (k: string) => (typeof u[k] === "number" && u[k] >= 0 ? u[k] : 0);
      const tokens = n("input_tokens") + n("cache_read_input_tokens") + n("cache_creation_input_tokens") + n("output_tokens");
      if (tokens > 0) usage = { tokens, ...(typeof m.message.model === "string" ? { model: m.message.model } : {}) };
    }
    return { kind: "assistant", texts, tools, ...(usage ? { usage } : {}), ...(todoOps.length ? { todoOps } : {}), ...(m.is_api_error_message || m.error ? { error: String(m.error || m.api_error || "api_error") } : {}) };
  }
  // Tool results (only the ones a TaskCreate needs: they carry the new task's id).
  if (m.type === "user" && !m.parent_tool_use_id && Array.isArray(m.message?.content)) {
    const results = m.message.content.filter((c: any) => c?.type === "tool_result" && typeof c.tool_use_id === "string").map((c: any) => ({
      useId: c.tool_use_id as string,
      text: (typeof c.content === "string" ? c.content : Array.isArray(c.content) ? c.content.map((x: any) => (typeof x?.text === "string" ? x.text : "")).join(" ") : "").slice(0, 300),
    }));
    return results.length ? { kind: "results", results } : null;
  }
  if (m.type === "system" && m.subtype === "compact_boundary") {
    const md = m.compact_metadata ?? {};
    return { kind: "compact", trigger: typeof md.trigger === "string" ? md.trigger : "auto", ...(typeof md.pre_tokens === "number" ? { preTokens: md.pre_tokens } : {}) };
  }
  if (m.type === "rate_limit_event" && m.rate_limit_info && typeof m.rate_limit_info === "object") {
    const w = m.rate_limit_info.unifiedWindows, limits: PlanLimits = {};
    for (const k of ["five_hour", "seven_day"] as const) {
      const x = w?.[k];
      if (x && typeof x.utilization === "number" && x.utilization >= 0)
        limits[k] = { used: Math.min(1, x.utilization), resetsAt: typeof x.resetsAt === "number" ? x.resetsAt : null };
    }
    return Object.keys(limits).length ? { kind: "limits", limits } : null;
  }
  if (m.type === "result") {
    const windows: Record<string, number> = {};
    for (const [name, mu] of Object.entries<any>(m.modelUsage && typeof m.modelUsage === "object" ? m.modelUsage : {}))
      if (typeof mu?.contextWindow === "number" && mu.contextWindow > 0) windows[name] = mu.contextWindow;
    return {
      ...(Object.keys(windows).length ? { windows } : {}),
      kind: "result",
      text: typeof m.result === "string" ? m.result : "",
      isError: m.is_error === true || (typeof m.subtype === "string" && m.subtype !== "success"),
      ...(typeof m.session_id === "string" ? { sessionId: m.session_id } : {}),
      ...(typeof m.total_cost_usd === "number" ? { costUsd: m.total_cost_usd } : {}),
      ...(typeof m.subtype === "string" ? { subtype: m.subtype } : {}),
    };
  }
  return null;
}

/** Strips anything that looks like a path to a secret or a token before an error is stored or shown. */
function tidyError(s: string): string {
  return s.replace(/\b(?:sk-ant-|bearer\s+)[^\s"']+/gi, "[hidden]").replace(/\s+/g, " ").trim().slice(0, 300);
}

export async function runClaude(o: RunOptions): Promise<RunResult> {
  const sector = o.sector ?? sectorFromCwd(o.cwd);
  const what = o.what ?? "claude run";
  const emit = (e: ClaudeEvent) => { try { o.onEvent?.(e); } catch {} };
  const done = (r: RunResult): RunResult => {
    logEngine(sector, "claude", `${what} (${o.model}${r.ok ? "" : ", failed"})`);
    emit(r.ok ? { type: "done", text: r.text } : { type: "error", text: r.error });
    return r;
  };

  if (o.bin === undefined && !findClaude()) return done({ sessionId: o.sessionId ?? "", text: "", ok: false, error: CLAUDE_MISSING, toolsUsed: [] });
  let argv: string[];
  try { argv = claudeArgs(o); } catch (e) {
    return done({ sessionId: o.sessionId ?? "", text: "", ok: false, error: (e as Error).message, toolsUsed: [] });
  }
  if (o.signal?.aborted) return done({ sessionId: o.sessionId ?? "", text: "", ok: false, error: "aborted", toolsUsed: [] });

  const home = process.env.HOME || homedir();
  try { mkdirSync(o.cwd, { recursive: true, mode: 0o700 }); } catch {}
  const timeout = AbortSignal.timeout(o.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const stop = o.signal ? AbortSignal.any([o.signal, timeout]) : timeout;

  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(argv, {
      cwd: o.cwd,
      // Only what Claude Code needs to find the user's login; none of the hub's own settings.
      env: {
        HOME: home, USER: process.env.USER || "", PATH: childPath(argv[0]!), LANG: "C.UTF-8",
        ...(process.env.CLAUDE_CONFIG_DIR ? { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR } : {}),
        DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        ...(o.env ?? {}),
      },
      stdin: new Blob([o.prompt]),
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (e) {
    return done({ sessionId: o.sessionId ?? "", text: "", ok: false, error: `claude couldn't start: ${tidyError((e as Error).message)}`, toolsUsed: [] });
  }

  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  let errTail = "";
  const errPump = (async () => {
    const r = (proc.stderr as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    try {
      for (;;) {
        const { value, done } = await r.read();
        if (done) break;
        errTail = (errTail + dec.decode(value, { stream: true })).slice(-2000);
      }
    } catch {}
  })();
  const kill = () => {
    try { proc.kill("SIGTERM"); } catch {}
    setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} }, 2000).unref?.();
    reader.cancel().catch(() => {});
  };
  stop.addEventListener("abort", kill, { once: true });

  const dec = new TextDecoder();
  let buf = "", sessionId = o.sessionId ?? "", lastText = "", apiError = "";
  let lastLimits: PlanLimits | undefined;
  const toolsUsed: string[] = [];
  let result: Extract<Parsed, { kind: "result" }> | null = null;
  // The agent's to-do list during this run. TaskCreate's id arrives in its result ("Task #4 created…").
  let lastUse: { tokens: number; model?: string } | null = null;
  let todos: Todo[] = [];
  const creating = new Map<string, string>();
  let seq = 0;
  const showTodos = () => emit({ type: "todos", todos: todos.map(t => ({ ...t })) });
  const applyTodo = (op: TodoOp) => {
    if (op.op === "set") { todos = op.todos; showTodos(); }
    else if (op.op === "create") creating.set(op.useId, op.text);
    else {
      const t = todos.find(x => x.id === op.id);
      if (!t) return;
      if (op.deleted) todos = todos.filter(x => x !== t);
      else { if (op.status) t.status = op.status; if (op.text) t.text = op.text; }
      showTodos();
    }
  };
  const take = (line: string) => {
    const p = line ? parseStreamLine(line) : null;
    if (!p) return;
    if (p.kind === "init") sessionId = p.sessionId;
    else if (p.kind === "assistant") {
      if (p.error) apiError = p.error;
      if (p.usage) lastUse = p.usage;
      for (const t of p.texts) { lastText = t; emit({ type: "text", text: t }); }
      for (const n of p.tools) { toolsUsed.push(n); emit({ type: "tool", name: n }); }
      for (const op of p.todoOps ?? []) applyTodo(op);
    } else if (p.kind === "results") {
      for (const r of p.results) {
        const text = creating.get(r.useId);
        if (text === undefined) continue;
        creating.delete(r.useId);
        const id = /#\s*(\d+)/.exec(r.text)?.[1] ?? String(++seq);
        todos.push({ id, text, status: "pending" });
        showTodos();
      }
    } else if (p.kind === "compact") {
      emit({ type: "compact", trigger: p.trigger, ...(p.preTokens !== undefined ? { preTokens: p.preTokens } : {}) });
    } else if (p.kind === "limits") {
      lastLimits = { ...lastLimits, ...p.limits };
      emit({ type: "limits", limits: p.limits });
    } else if (p.kind === "result") {
      result = p;
      if (lastUse) {
        const w = p.windows ? (lastUse.model && p.windows[lastUse.model]) || Math.max(...Object.values(p.windows)) : undefined;
        emit({ type: "context", context: { tokens: lastUse.tokens, ...(w ? { window: w } : {}), ...(lastUse.model ? { model: lastUse.model } : {}) } });
      }
      if (p.sessionId) sessionId = p.sessionId;
    }
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        take(buf.slice(0, nl).trim());
        buf = buf.slice(nl + 1);
      }
    }
    take(buf.trim());
  } catch {
    // reader cancelled by kill()
  } finally {
    stop.removeEventListener("abort", kill);
    if (proc.exitCode === null && (stop.aborted || result === null)) kill();
  }
  const code = await proc.exited.catch(() => -1);
  await Promise.race([errPump, Bun.sleep(500)]);

  const r = result as Extract<Parsed, { kind: "result" }> | null;
  const text = (r?.text || lastText).trim();
  const base = { sessionId, text, toolsUsed, ...(r?.costUsd !== undefined ? { costUsd: r.costUsd } : {}) };
  if (o.signal?.aborted) return done({ ...base, ok: false, error: "aborted" });
  if (timeout.aborted) return done({ ...base, ok: false, error: "timed out" });
  const fail = (error: string) => done({ ...base, ok: false, error, ...(isLimitError(error) && limitResetAt(error, lastLimits, Date.now()) ? { limitResetAt: limitResetAt(error, lastLimits, Date.now())! } : {}) });
  if (!r) return fail(tidyError(errTail) || `claude exited (${code}) without a result`);
  if (r.isError || apiError) return fail(tidyError(apiError ? `${apiError}: ${r.text}` : r.text || r.subtype || "error"));
  return done({ ...base, ok: true });
}
