// The whole path with the real runner, a fake `claude` and the real MCP server: The owner's message ->
// Claude Code process (argv checked) -> MCP tool calls -> the hub -> the thread. No real Claude.

import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recentEngineRows } from "../src/claude/engine-log";
import { runClaude } from "../src/claude/run";
import { makeBuilder } from "./builder-helpers";

const FAKE = join(import.meta.dir, "fixtures", "fake-claude.ts");
const log = join(mkdtempSync(join(tmpdir(), "builder-e2e-")), "claude.log");
writeFileSync(log, "");
const servers: { stop(): void }[] = [];
afterAll(() => servers.forEach(s => s.stop()));

async function boot() {
  let handle: (r: Request) => Promise<Response> = async () => new Response("no");
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: r => handle(r) });
  servers.push(server);
  const t = await makeBuilder({
    hubUrl: `http://127.0.0.1:${server.port}`,
    run: o => runClaude({ ...o, bin: [process.execPath, FAKE], env: { ...o.env, FAKE_CLAUDE_LOG: log } }),
    allowedHosts: ["argos.example.ts.net", `127.0.0.1:${server.port}`],
  });
  handle = r => t.inner.handle(r);
  return t;
}

describe("Builder with the real runner and a fake claude", () => {
  test("a run uses the right flags, the agent's MCP tools reach the hub, and the reply is stored", async () => {
    const t = await boot();
    const p = await t.newProject("Mount");
    await t.say(p.id, `Plan it #mcp\n#call:list_agents:{}\n#call:ask_owner:{"question":"Which database?","options":["Postgres","SQLite"]}`);
    await t.b.runtime.idle();
    const th = t.b.store.thread("builder:mount");
    const reply = th.find(m => m.role === "agent" && m.kind === "text")!;
    expect(reply.text).toContain("tools: send_to_agent,report_to_coordinator,ask_owner");
    expect(reply.text).toContain("list_agents:");
    const q = th.find(m => m.kind === "question")!;
    expect(q.text).toBe("Which database?");
    expect(q.author).toBe("coordinator");
    expect(t.fh.board[0]).toMatchObject({ status: "waiting_owner", project: "mount" });
    // what claude was started with
    const run = JSON.parse(readFileSync(log, "utf8").trim().split("\n").at(-1)!);
    expect(run.cwd.endsWith("/Projects/mount")).toBe(true);
    const a = run.argv as string[];
    expect(a[a.indexOf("--permission-mode") + 1]).toBe("bypassPermissions");
    expect(a[a.indexOf("--model") + 1]).toBe("opus");   // coordinators default to Opus (The owner, 2026-12-09)
    expect(a).toContain("--strict-mcp-config");
    expect(a[a.indexOf("--append-system-prompt") + 1]).toContain("Mount");
    // the session is saved and resumed
    const sid = t.b.store.agent("mount", "coordinator")!.session_id!;
    expect(sid).toMatch(/^[0-9a-f-]{36}$/);
    await t.post(`/api/builder/questions/${q.id}/answer`, { text: "Prusa" });
    await t.b.runtime.idle();
    const run2 = JSON.parse(readFileSync(log, "utf8").trim().split("\n").at(-1)!);
    expect(run2.argv[run2.argv.indexOf("--resume") + 1]).toBe(sid);
    expect(run2.prompt).toContain("[The owner] Prusa");
  });

  test("a helper's tools: report_to_coordinator wakes the coordinator", async () => {
    const t = await boot();
    const p = await t.newProject("Mount2");
    await t.post(`/api/builder/projects/${p.id}/agents`, { name: "CAD" });
    await t.say(p.id, `Model it #mcp\n#call:report_to_coordinator:{"text":"Clamp modelled","done":true}`, "cad");
    await t.b.runtime.idle();
    const co = t.b.store.thread("builder:mount2");
    expect(co.some(m => m.meta?.relay?.from === "cad" && m.text === "Clamp modelled")).toBe(true);
    expect(t.b.store.agent("mount2", "cad")!.status).toBe("done");
    // the coordinator ran because of it
    const last = JSON.parse(readFileSync(log, "utf8").trim().split("\n").at(-1)!);
    expect(last.prompt).toContain("[From CAD] Clamp modelled");
  });

  test("a run is logged as Builder's Claude work, and a lost session recovers", async () => {
    const t = await boot();
    const p = await t.newProject("Mount3");
    await t.say(p.id, "hello"); await t.b.runtime.idle();
    const row = recentEngineRows().filter(r => r.what.startsWith("builder: mount3/coordinator")).at(-1)!;
    expect(row).toMatchObject({ sector: "builder", engine: "claude" });
    await t.say(p.id, "again #nosession"); await t.b.runtime.idle();
    const last = t.b.store.thread("builder:mount3").at(-1)!;
    expect(last.role).toBe("agent");                       // recovered: not a failure note
    expect(last.text).toContain("fake reply");
  });
});
