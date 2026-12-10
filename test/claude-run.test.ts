// src/claude/run.ts against a fake claude binary (no real Claude runs).

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recentEngineRows } from "../src/claude/engine-log";
import { claudeArgs, parseStreamLine, runClaude, sectorFromCwd, type ClaudeEvent, type RunOptions } from "../src/claude/run";

const FAKE = [process.execPath, join(import.meta.dir, "fixtures", "fake-claude.ts")];
const tmp = () => mkdtempSync(join(tmpdir(), "claude-run-"));

function base(over: Partial<RunOptions> = {}): RunOptions {
  return { cwd: join(tmp(), "sectors", "secretary"), prompt: "hello there", model: "sonnet", permissionMode: "default", bin: FAKE, ...over };
}

describe("claudeArgs", () => {
  test("default permission mode runs as dontAsk with no prompts, project settings, strict MCP", () => {
    const a = claudeArgs(base({ allowedTools: ["Read(//n/**)", "mcp__hub__recall"], disallowedTools: ["Bash"], tools: ["Read", "Skill"], mcpConfig: "/x.json", addDirs: ["/n"], appendSystemPrompt: "be brief" }));
    const s = a.join(" ");
    expect(s).toContain("-p --output-format stream-json --verbose --model sonnet --permission-mode dontAsk --permission-prompts none --setting-sources project --strict-mcp-config");
    expect(s).toContain("--tools Read,Skill");
    expect(s).toContain("--mcp-config /x.json");
    expect(s).toContain("--allowedTools Read(//n/**) mcp__hub__recall --disallowedTools Bash");
    expect(s).toContain("--add-dir /n");
    expect(a.slice(-2)).toEqual(["--append-system-prompt", "be brief"]);
    expect(a).not.toContain("--resume");
    expect(a).not.toContain("hello there"); // the prompt goes on stdin
  });

  test("bypassPermissions and resume", () => {
    const a = claudeArgs(base({ permissionMode: "bypassPermissions", sessionId: "0b0c6f5e-1111-4222-8333-944455556666", model: "opus" }));
    expect(a.join(" ")).toContain("--model opus --permission-mode bypassPermissions");
    expect(a.slice(-2)).toEqual(["--resume", "0b0c6f5e-1111-4222-8333-944455556666"]);
  });

  test("the leads stay dontAsk with no prompts; a Builder mode that asks names who answers", () => {
    const lead = claudeArgs(base({})).join(" ");
    expect(lead).toContain("--permission-mode dontAsk --permission-prompts none");
    expect(lead).not.toContain("--permission-prompt-tool");
    for (const m of ["auto", "acceptEdits", "manual", "plan"] as const)
      expect(claudeArgs(base({ permissionMode: m })).join(" ")).toContain(`--permission-mode ${m} --permission-prompts none`);
    const ask = claudeArgs(base({ permissionMode: "manual", permissionPromptTool: "mcp__hub__permission_prompt" })).join(" ");
    expect(ask).toContain("--permission-mode manual --permission-prompts host --permission-prompt-tool mcp__hub__permission_prompt");
  });

  test("refuses odd session ids and modes", () => {
    expect(() => claudeArgs(base({ sessionId: "--dangerously-skip-permissions" }))).toThrow();
    const f = claudeArgs(base({ model: "fable", effort: "medium" }));
    expect(f.slice(f.indexOf("--model"), f.indexOf("--model") + 2)).toEqual(["--model", "fable"]);
    expect(f.slice(f.indexOf("--effort"), f.indexOf("--effort") + 2)).toEqual(["--effort", "medium"]);
    expect(claudeArgs(base({})).includes("--effort")).toBe(false);
    expect(() => claudeArgs(base({ effort: "ultra" as any }))).toThrow();
    expect(() => claudeArgs(base({ permissionMode: "yolo" as never }))).toThrow();
    expect(() => claudeArgs(base({ permissionMode: "manual", permissionPromptTool: "--dangerously-skip-permissions" }))).toThrow();
    expect(() => claudeArgs(base({ model: "gpt" as never }))).toThrow();
  });

  test("sector from cwd", () => {
    expect(sectorFromCwd("/home/me/sectors/study")).toBe("study");
    expect(sectorFromCwd("/home/me/sectors/secretary/sub")).toBe("secretary");
    expect(sectorFromCwd("/home/me/Projects/ear-mount")).toBe("builder");
  });
});

describe("parseStreamLine", () => {
  test("init, assistant text and tools, result", () => {
    expect(parseStreamLine(JSON.stringify({ type: "system", subtype: "init", session_id: "abc" }))).toEqual({ kind: "init", sessionId: "abc" });
    expect(parseStreamLine(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "hi" }, { type: "tool_use", name: "mcp__hub__thread_post" }] } })))
      .toEqual({ kind: "assistant", texts: ["hi"], tools: ["mcp__hub__thread_post"] });
    expect(parseStreamLine(JSON.stringify({ type: "assistant", parent_tool_use_id: "t1", message: { content: [{ type: "text", text: "sub" }] } }))).toBeNull();
    expect(parseStreamLine(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done", total_cost_usd: 0.5, session_id: "abc" })))
      .toEqual({ kind: "result", text: "done", isError: false, sessionId: "abc", costUsd: 0.5, subtype: "success" });
    expect(parseStreamLine("not json")).toBeNull();
    expect(parseStreamLine(JSON.stringify({ type: "user" }))).toBeNull();
  });

  test("to-do tools and compaction", () => {
    const say = (c: unknown) => parseStreamLine(JSON.stringify({ type: "assistant", message: { content: [c] } }));
    expect(say({ type: "tool_use", id: "a", name: "TodoWrite", input: { todos: [{ content: "One", status: "completed" }, { content: "Two", status: "odd" }, { content: "" }] } }))
      .toEqual({ kind: "assistant", texts: [], tools: ["TodoWrite"], todoOps: [{ op: "set", todos: [{ text: "One", status: "completed" }, { text: "Two", status: "pending" }] }] });
    expect(say({ type: "tool_use", id: "b", name: "TaskCreate", input: { subject: "Three" } })!).toMatchObject({ todoOps: [{ op: "create", useId: "b", text: "Three" }] });
    expect(say({ type: "tool_use", id: "c", name: "TaskUpdate", input: { taskId: 3, status: "in_progress" } })!).toMatchObject({ todoOps: [{ op: "update", id: "3", status: "in_progress" }] });
    expect(parseStreamLine(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "b", content: [{ type: "text", text: "Task #3 created" }] }] } })))
      .toEqual({ kind: "results", results: [{ useId: "b", text: "Task #3 created" }] });
    expect(parseStreamLine(JSON.stringify({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 367000 } })))
      .toEqual({ kind: "compact", trigger: "auto", preTokens: 367000 });
  });
});

describe("runClaude with a fake claude", () => {
  test("a run: text, session id, cost, events, one engine_log row", async () => {
    const before = recentEngineRows().length;
    const events: ClaudeEvent[] = [];
    const log = join(tmp(), "calls.jsonl");
    const r = await runClaude(base({ onEvent: e => events.push(e), env: { FAKE_CLAUDE_LOG: log }, what: "lead: test" }));
    expect(r.ok).toBe(true);
    expect(r.text).toBe("fake reply to: hello there");
    expect(r.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.costUsd).toBe(0.0123);
    expect(events.map(e => e.type)).toEqual(["text", "done"]);
    const rows = recentEngineRows().slice(before);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sector: "secretary", engine: "claude" });
    expect(rows[0]!.what).toContain("lead: test");
    const call = JSON.parse(readFileSync(log, "utf8").trim());
    expect(call.prompt).toBe("hello there");
    expect(call.cwd).toEndWith(join("sectors", "secretary"));
  });

  test("the agent's to-do list and an auto-compaction come through as events", async () => {
    const events: ClaudeEvent[] = [];
    const r = await runClaude(base({ prompt: "go #todos #compact", onEvent: e => events.push(e) }));
    expect(r.ok).toBe(true);
    expect(events.find(e => e.type === "compact")).toEqual({ type: "compact", trigger: "auto", preTokens: 367000 });
    const lists = events.filter(e => e.type === "todos").map(e => e.todos);
    expect(lists.at(-1)).toEqual([{ text: "Find the bug", status: "completed" }, { text: "Fix it", status: "in_progress" }, { id: "7", text: "Write a test", status: "completed" }]);
    expect(JSON.stringify(lists)).not.toContain("sub step");
  });

  test("resumes the given session", async () => {
    const id = "0b0c6f5e-1111-4222-8333-944455556666";
    const r = await runClaude(base({ sessionId: id }));
    expect(r.ok).toBe(true);
    expect(r.sessionId).toBe(id);
  });

  test("reports tools used", async () => {
    const events: ClaudeEvent[] = [];
    const r = await runClaude(base({ prompt: "go #tool:mcp__hub__thread_post", onEvent: e => events.push(e) }));
    expect(r.toolsUsed).toEqual(["mcp__hub__thread_post"]);
    expect(events.find(e => e.type === "tool")?.name).toBe("mcp__hub__thread_post");
  });

  test("an error result is not ok", async () => {
    const events: ClaudeEvent[] = [];
    const r = await runClaude(base({ prompt: "#fail", onEvent: e => events.push(e) }));
    expect(r.ok).toBe(false);
    expect(r.error).toContain("something went wrong");
    expect(events.at(-1)?.type).toBe("error");
  });

  test("a crash gives stderr as the error", async () => {
    const r = await runClaude(base({ prompt: "#crash" }));
    expect(r.ok).toBe(false);
    expect(r.error).toContain("something broke");
  });

  test("unknown session: the error says so", async () => {
    const r = await runClaude(base({ prompt: "#nosession", sessionId: "0b0c6f5e-1111-4222-8333-944455556666" }));
    expect(r.ok).toBe(false);
    expect(r.error).toContain("No conversation found");
  });

  test("timeout kills the run", async () => {
    const t = Date.now();
    const r = await runClaude(base({ prompt: "#slow", timeoutMs: 700 }));
    expect(r.ok).toBe(false);
    expect(r.error).toBe("timed out");
    expect(r.sessionId).toMatch(/^[0-9a-f-]{36}$/); // the init line came before the wait
    expect(Date.now() - t).toBeLessThan(8000);
  });

  test("abort stops the run", async () => {
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 500);
    const r = await runClaude(base({ prompt: "#slow", signal: ctl.signal }));
    expect(r.ok).toBe(false);
    expect(r.error).toBe("aborted");
  });

  test("a missing binary fails cleanly", async () => {
    const r = await runClaude(base({ bin: "/nonexistent/claude" }));
    expect(r.ok).toBe(false);
    expect(r.error).toBeTruthy();
  });
});
