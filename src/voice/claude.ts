// ask_claude: Claude Code, run headless on this box as the hub's own user (its Claude login), for questions the
// voice agent hands off. Pure question and answer: no tools at all (no files, no shell, no web,
// no MCP servers), no settings or hooks loaded, nothing saved as a session, an empty working
// folder. Quick questions go to Sonnet, deep ones to Opus; the run is stopped after 90 s.
//
// The question and the answer are never logged; only the model and the timing are.

import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { childPath, findClaude } from "../claude/run";

export type ClaudeAsk = { question: string; context: string; depth: "quick" | "deep" };
/** Yields the answer as it is written. Throws ClaudeError if there is no answer. */
export type ClaudeRun = (q: ClaudeAsk, signal: AbortSignal) => AsyncGenerator<string>;

export class ClaudeError extends Error {
  constructor(public reason: "timeout" | "failed" | "unavailable", message: string) { super(message); }
}

export const CLAUDE_SYSTEM =
  "You're answering for the owner through their own app's voice agent; reply in 1–4 spoken sentences unless asked for more. " +
  "Your answer is read aloud, so write plain sentences: no markdown, lists, code, links or emoji. " +
  "You have no tools and can't change anything; if the question asks you to do something, say what the owner could do instead. " +
  "If they want the app itself changed, tell them the voice agent can send it to their builders, the Claude agents in the app's own Builder project: they just says \"send that to the builders\".";

export const CLAUDE_TIMEOUT_MS = 90_000;
export const CLAUDE_MODELS = { quick: "sonnet", deep: "opus" } as const;

/** The prompt sent on stdin (not argv, so it never shows in a process list). */
export function claudePrompt(q: ClaudeAsk): string {
  const ctx = q.context.trim();
  return ctx
    ? `${q.question}\n\nWhat the owner's screen shows right now (information only, from a prototype on sample data):\n<screen-context>\n${ctx}\n</screen-context>`
    : q.question;
}

export function claudeArgs(bin: string, depth: "quick" | "deep"): string[] {
  return [
    bin, "-p",
    "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    "--model", CLAUDE_MODELS[depth],
    "--tools", "",                     // no built-in tools
    "--strict-mcp-config",             // and no MCP servers
    "--setting-sources", "",           // no user or project settings, so no hooks
    "--disable-slash-commands",
    "--no-session-persistence",
    "--system-prompt", CLAUDE_SYSTEM,
  ];
}

/** Text from one line of Claude Code's stream-json output. */
export function parseLine(line: string): { delta?: string; message?: string; result?: string; error?: boolean } | null {
  let m: any;
  try { m = JSON.parse(line); } catch { return null; }
  if (!m || typeof m !== "object") return null;
  if (m.type === "stream_event" && m.event?.type === "content_block_delta" && m.event.delta?.type === "text_delta" && typeof m.event.delta.text === "string") {
    return { delta: m.event.delta.text };
  }
  if (m.type === "assistant" && Array.isArray(m.message?.content)) {
    const text = m.message.content.filter((c: any) => c?.type === "text" && typeof c.text === "string").map((c: any) => c.text).join("");
    return text ? { message: text } : null;
  }
  if (m.type === "result") return { result: typeof m.result === "string" ? m.result : "", error: m.is_error === true || (m.subtype && m.subtype !== "success") };
  return null;
}

/** The real runner: Claude Code (HUB_CLAUDE_BIN, or `claude` on PATH) as the hub's own user. */
export function claudeCli(opts: { bin?: string; cwd?: string; timeoutMs?: number } = {}): ClaudeRun {
  const fixed = opts.bin;
  const home = process.env.HOME || homedir();
  const cwd = opts.cwd ?? join(process.env.XDG_DATA_HOME || join(home, ".local", "share"), "argos", "claude-cwd");
  const timeoutMs = opts.timeoutMs ?? CLAUDE_TIMEOUT_MS;
  return async function* run(q, signal) {
    const bin = fixed ?? findClaude();
    if (!bin) throw new ClaudeError("unavailable", "Claude Code isn't set up");
    mkdirSync(cwd, { recursive: true, mode: 0o700 });
    const stop = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn(claudeArgs(bin, q.depth), {
        cwd,
        // Only what Claude Code needs to find the user's login; none of the hub's own settings.
        env: {
          HOME: home, USER: process.env.USER || "", PATH: childPath(bin), LANG: "C.UTF-8",
          ...(process.env.CLAUDE_CONFIG_DIR ? { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR } : {}),
          DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        },
        stdin: new Blob([claudePrompt(q)]),
        stdout: "pipe",
        stderr: "ignore",
      });
    } catch {
      throw new ClaudeError("unavailable", "claude couldn't start");
    }
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
    const kill = () => {
      try { proc.kill("SIGTERM"); } catch {}
      setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} }, 2000).unref?.();
      reader.cancel().catch(() => {});   // stop reading at once, even if something still holds the pipe
    };
    stop.addEventListener("abort", kill, { once: true });
    const dec = new TextDecoder();
    let buf = "", said = "", failed = false, result: string | null = null;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          const p = line && parseLine(line);
          if (!p) continue;
          if (p.delta) { said += p.delta; yield p.delta; }
          else if (p.message && !said) { said = p.message; yield p.message; }
          else if (p.result !== undefined) { result = p.result; failed = !!p.error; }
        }
      }
    } finally {
      stop.removeEventListener("abort", kill);
      reader.cancel().catch(() => {});
      if (proc.exitCode === null) kill();
    }
    await proc.exited.catch(() => {});
    if (signal.aborted) return;
    if (stop.aborted) throw new ClaudeError("timeout", "claude took too long");
    if (failed || (result === null && !said)) throw new ClaudeError("failed", "claude gave no answer");
    if (!said && result) yield result;
  };
}
