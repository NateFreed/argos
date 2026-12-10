import { describe, expect, test } from "bun:test";
import { parseStreamLine } from "../src/claude/run";

// Lines as `claude -p --output-format stream-json --verbose` (2.1.339) really emits them.
describe("usage in the Claude stream", () => {
  test("rate_limit_event gives the 5-hour and weekly windows", () => {
    const p = parseStreamLine(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType: "five_hour",
      unifiedWindows: { five_hour: { utilization: 0.66, resetsAt: 1796858400, status: "allowed" }, seven_day: { utilization: 0.45, resetsAt: 1796922000 } } } }));
    expect(p).toEqual({ kind: "limits", limits: { five_hour: { used: 0.66, resetsAt: 1796858400 }, seven_day: { used: 0.45, resetsAt: 1796922000 } } });
  });
  test("a rate_limit_event without windows is ignored", () => {
    expect(parseStreamLine(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "allowed" } }))).toBeNull();
  });
  test("assistant usage counts input + cache read + cache creation + output; subagents don't", () => {
    const m = { type: "assistant", message: { model: "claude-haiku-5-5", content: [{ type: "text", text: "hi" }],
      usage: { input_tokens: 2, cache_creation_input_tokens: 3154, cache_read_input_tokens: 649, output_tokens: 4 } } };
    expect((parseStreamLine(JSON.stringify(m)) as any).usage).toEqual({ tokens: 3809, model: "claude-haiku-5-5" });
    expect(parseStreamLine(JSON.stringify({ ...m, parent_tool_use_id: "x" }))).toBeNull();
  });
  test("result carries each model's context window", () => {
    const p = parseStreamLine(JSON.stringify({ type: "result", subtype: "success", result: "ok", modelUsage: { "claude-haiku-5-5": { contextWindow: 1000000 } } }));
    expect((p as any).windows).toEqual({ "claude-haiku-5-5": 1000000 });
  });
});
