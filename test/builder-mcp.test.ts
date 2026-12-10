import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { tools } from "../src/builder/mcp-tools";
import { makeBuilder } from "./builder-helpers";

describe("Builder's agent tools", () => {
  test("every tool has a name, a description and an object schema, and the handler goes through the hub", async () => {
    expect(tools.map(t => t.name)).toEqual(["send_to_agent", "report_to_coordinator", "ask_owner", "project_tasks", "add_tile", "list_agents", "read_thread", "open_thread", "close_thread", "notify_owner", "share_artifact", "propose_merge"]);
    for (const t of tools) { expect(t.description.length).toBeGreaterThan(20); expect(t.inputSchema.type).toBe("object"); }
    const t = await makeBuilder();
    const p = await t.newProject();
    process.env.HUB_BUILDER_PROJECT = p.id; process.env.HUB_BUILDER_AGENT = "coordinator";
    try {
      const api = async (path: string, o: any) => (await t.req(o.method, path, o.body)).json();
      const out = await tools.find(x => x.name === "list_agents")!.handler({}, api as any);
      expect(JSON.parse(out)[0].id).toBe("coordinator");
      await expect(tools.find(x => x.name === "send_to_agent")!.handler({ to: "ghost", text: "x" }, api as any)).rejects.toThrow(/No agent/);
    } finally { delete process.env.HUB_BUILDER_PROJECT; delete process.env.HUB_BUILDER_AGENT; }
  });

  test("the stand-alone MCP server speaks JSON-RPC on stdio", async () => {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "scripts", "builder-mcp.ts"), "--sector", "builder"], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    const send = (m: unknown) => { (proc.stdin as any).write(JSON.stringify(m) + "\n"); };
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    (proc.stdin as any).flush?.();
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
    let buf = "";
    const lines: any[] = [];
    while (lines.length < 2) {
      const { value, done } = await reader.read(); if (done) break;
      buf += new TextDecoder().decode(value);
      let nl; while ((nl = buf.indexOf("\n")) >= 0) { lines.push(JSON.parse(buf.slice(0, nl))); buf = buf.slice(nl + 1); }
    }
    proc.kill();
    expect(lines[0].result.serverInfo.name).toBe("nuc-builder");
    expect(lines[1].result.tools.map((x: any) => x.name)).toContain("ask_owner");
  });
});
