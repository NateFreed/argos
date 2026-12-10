// A small MCP stdio server (plain newline-delimited JSON-RPC, no packages) that gives one Builder
// agent its team tools. Claude Code starts it from the per-agent config the hub writes; the
// agent's project and id come from HUB_BUILDER_PROJECT / HUB_BUILDER_AGENT, the hub from HUB_URL.
// The tools are src/builder/mcp-tools.ts, shared with scripts/hub-mcp.ts --sector builder.

import { tools } from "../src/builder/mcp-tools";

const send = (m: unknown) => process.stdout.write(JSON.stringify(m) + "\n");
const byName = new Map(tools.map(t => [t.name, t]));

async function handle(msg: any) {
  const { id, method, params } = msg;
  if (id === undefined) return; // notifications (initialized, cancelled): nothing to answer
  if (method === "initialize") {
    return send({ jsonrpc: "2.0", id, result: { protocolVersion: params?.protocolVersion ?? "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "nuc-builder", version: "1" } } });
  }
  if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
  if (method === "tools/list") {
    return send({ jsonrpc: "2.0", id, result: { tools: tools.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) } });
  }
  if (method === "tools/call") {
    const t = byName.get(params?.name);
    if (!t) return send({ jsonrpc: "2.0", id, error: { code: -32602, message: `unknown tool ${params?.name}` } });
    try {
      const text = await t.handler(params.arguments ?? {});
      return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });
    } catch (e) {
      return send({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: String((e as Error).message ?? e) }] } });
    }
  }
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: `no method ${method}` } });
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  buf += chunk;
  let nl: number;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    try { void handle(JSON.parse(line)); } catch { /* ignore garbage */ }
  }
});
