// A stand-in for /usr/bin/claude in tests: `bun test/fixtures/fake-claude.ts -p ...`.
// It prints stream-json like Claude Code 2.1 does. What it does depends on the prompt (stdin):
//   #fail     a result with is_error
//   #crash    exits 1 with a message on stderr and no result
//   #slow     waits 30 s before answering (for timeouts and aborts)
//   #tool:<name>   says it called that tool before answering
//   #nosession     --resume of any id fails like Claude Code does for an unknown id
//   #todos    keeps a to-do list: TodoWrite, then TaskCreate (its id comes back in the tool result) and TaskUpdate
//   #compact  auto-compacts first (a compact_boundary line, as Claude Code prints near the context limit)
//   #mcp      runs the MCP config's first server: initialize, tools/list, then tools/call
//             for each "#call:<tool>:<json args>" line, and echoes the results as text
// Otherwise it answers "fake reply to: <first line>". Every run appends its argv, cwd and
// prompt to $FAKE_CLAUDE_LOG (JSON lines) when that's set.

import { appendFileSync, readFileSync } from "node:fs";

const argv = process.argv.slice(2);
const prompt = await new Response(Bun.stdin.stream()).text();
const arg = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
if (process.env.FAKE_CLAUDE_LOG) appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ argv, cwd: process.cwd(), prompt }) + "\n");

const resume = arg("--resume");
const sessionId = resume ?? crypto.randomUUID();
const out = (m: unknown) => process.stdout.write(JSON.stringify(m) + "\n");

if (resume && prompt.includes("#nosession")) {
  process.stderr.write(`No conversation found with session ID: ${resume}\n`);
  process.exit(1);
}
if (prompt.includes("#crash")) {
  process.stderr.write("something broke\n");
  process.exit(1);
}

out({ type: "system", subtype: "init", session_id: sessionId, cwd: process.cwd(), model: arg("--model"), permissionMode: arg("--permission-mode"), tools: [] });
if (prompt.includes("#slow")) await Bun.sleep(30_000);
if (prompt.includes("#compact")) out({ type: "system", subtype: "compact_boundary", session_id: sessionId, compact_metadata: { trigger: "auto", pre_tokens: 367_000 } });
if (prompt.includes("#todos")) {
  const say = (c: unknown[]) => out({ type: "assistant", session_id: sessionId, parent_tool_use_id: null, message: { role: "assistant", content: c } });
  say([{ type: "tool_use", id: "tw1", name: "TodoWrite", input: { todos: [{ content: "Find the bug", status: "completed", activeForm: "Finding" }, { content: "Fix it", status: "in_progress", activeForm: "Fixing" }] } }]);
  say([{ type: "tool_use", id: "tc1", name: "TaskCreate", input: { subject: "Write a test", description: "x" } }]);
  out({ type: "user", session_id: sessionId, parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tc1", content: "Task #7 created successfully: Write a test" }] } });
  say([{ type: "tool_use", id: "tu1", name: "TaskUpdate", input: { taskId: "7", status: "completed" } }]);
  // A subagent's own list isn't the agent's.
  out({ type: "assistant", session_id: sessionId, parent_tool_use_id: "sub1", message: { role: "assistant", content: [{ type: "tool_use", id: "tw2", name: "TodoWrite", input: { todos: [{ content: "sub step", status: "pending" }] } }] } });
}

const content: unknown[] = [];
for (const m of prompt.matchAll(/#tool:([A-Za-z0-9_]+)/g)) content.push({ type: "tool_use", id: crypto.randomUUID(), name: m[1], input: {} });

let mcpText = "";
if (prompt.includes("#mcp")) {
  const cfgArg = arg("--mcp-config")!;
  const cfg = JSON.parse(cfgArg.trim().startsWith("{") ? cfgArg : readFileSync(cfgArg, "utf8"));
  const [name, server] = Object.entries(cfg.mcpServers as Record<string, { command: string; args: string[]; env?: Record<string, string> }>)[0]!;
  const child = Bun.spawn([server.command, ...server.args], { env: { ...server.env, PATH: process.env.PATH ?? "" }, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  const reader = child.stdout.getReader();
  let buf = "";
  const dec = new TextDecoder();
  const rpc = async (id: number, method: string, params: unknown) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    child.stdin.flush();
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl >= 0) { const line = buf.slice(0, nl); buf = buf.slice(nl + 1); const m = JSON.parse(line); if (m.id === id) return m; continue; }
      const { value, done } = await reader.read();
      if (done) throw new Error("mcp server closed");
      buf += dec.decode(value, { stream: true });
    }
  };
  await rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-claude", version: "0" } });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  const list = await rpc(2, "tools/list", {});
  mcpText += `tools: ${list.result.tools.map((t: { name: string }) => t.name).join(",")}\n`;
  let id = 3;
  for (const m of prompt.matchAll(/^#call:([a-z_]+):(.*)$/gm)) {
    content.push({ type: "tool_use", id: crypto.randomUUID(), name: `mcp__${name}__${m[1]}`, input: JSON.parse(m[2]!) });
    const r = await rpc(id++, "tools/call", { name: m[1], arguments: JSON.parse(m[2]!) });
    mcpText += `${m[1]}: ${JSON.stringify(r.result ?? r.error)}\n`;
  }
  child.stdin.end();
  child.kill();
}

const text = prompt.includes("#fail") ? "something went wrong" : mcpText || `fake reply to: ${prompt.split("\n")[0]}`;
content.push({ type: "text", text });
out({ type: "assistant", session_id: sessionId, parent_tool_use_id: null, message: { role: "assistant", content } });
out({
  type: "result", subtype: "success", is_error: prompt.includes("#fail"), result: text, session_id: sessionId,
  total_cost_usd: 0.0123, num_turns: 1,
});
