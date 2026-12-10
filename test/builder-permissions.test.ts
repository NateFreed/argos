// Each Builder session's permission mode (The owner, 2026-12-09: "for each claude session I should have a
// way to change it's mode and bypass permissions should be the default setting"), and the Allow
// cards a mode that asks puts in front of him.

import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { makeBuilder } from "./builder-helpers";
import { COORD_DENY, SELF_APP_DENY, permissionOpts } from "../src/builder/agents";
import { permissionPrompt } from "../src/builder/mcp-tools";
import { DEFAULT_MODE, familyOf, isSessionMode, modeAsks, modePromptNote, permissionSummary, SESSION_MODES } from "../src/claude/modes";

type T = Awaited<ReturnType<typeof makeBuilder>>;
const msgs = (t: T, thread: string) => t.b.store.thread(thread);
const view = async (t: T, p: string, a: string) => (await t.get(`/api/builder/projects/${p}`)).agents.find((x: any) => x.id === a);
/** What the MCP process's `api` is: (path, {method, body}) -> parsed JSON. */
const apiFor = (t: T, project: string, agent: string) => async (path: string, o?: { body?: any }) => (await t.post(path, { ...o?.body, project, agent })).body;
const cards = (t: T, thread: string) => msgs(t, thread).filter(m => m.meta?.permission);
async function until(f: () => boolean, ms = 3000) { const end = Date.now() + ms; while (!f()) { if (Date.now() > end) throw new Error("timed out"); await Bun.sleep(20); } }
async function setup(mode?: string) {
  const t = await makeBuilder();
  const p = await t.newProject();
  await t.tool(p.id, "coordinator", "open_thread", { name: "Mount" });
  if (mode) expect((await t.patch(`/api/builder/projects/${p.id}/agents/mount`, { permission_mode: mode })).status).toBe(200);
  return { t, p, th: `builder:${p.id}:mount` };
}
afterEach(() => { delete process.env.HUB_PERMISSION_WAIT_MS; });

describe("the shared modes (src/claude/modes.ts, for any session the hub runs)", () => {
  test("the list, its check, which modes ask, and what a card says", () => {
    expect(SESSION_MODES).toEqual(["bypassPermissions", "auto", "acceptEdits", "manual", "plan"]);
    expect(DEFAULT_MODE).toBe("bypassPermissions");
    expect(["manual", "plan", "yolo", "default", null].map(isSessionMode)).toEqual([true, true, false, false, false]);   // "default" is the leads' dontAsk, not a picker choice
    expect(SESSION_MODES.filter(modeAsks)).toEqual(["auto", "acceptEdits", "manual", "plan"]);
    expect(modePromptNote("bypassPermissions")).toBe("");
    expect(permissionSummary("Bash", { command: "npm test" })).toEqual({ label: "run a command", detail: "npm test" });
    expect(permissionSummary("mcp__gh__create_issue", { title: "x" }).label).toBe("use gh › create_issue");
    expect(["Write", "Edit", "MultiEdit", "Bash"].map(familyOf)).toEqual(["edit", "edit", "edit", "Bash"]);
  });
});

describe("permission mode per session", () => {
  test("bypass permissions until the owner picks another mode; then the hub answers its prompts", async () => {
    const { t, p } = await setup();
    expect((await view(t, p.id, "mount")).permission_mode).toBe("bypassPermissions");
    expect((await view(t, p.id, "coordinator")).permission_mode).toBe("bypassPermissions");
    await t.say(p.id, "go", "mount"); await t.b.runtime.idle();
    expect(t.calls[0]).toMatchObject({ permissionMode: "bypassPermissions" });
    expect(t.calls[0]!.permissionPromptTool).toBeUndefined();
    expect(t.calls[0]!.allowedTools).toBeUndefined();
    expect(JSON.parse(readFileSync(t.calls[0]!.mcpConfig!, "utf8")).mcpServers.hub.env.HUB_BUILDER_ASKS).toBeUndefined();

    expect((await t.patch(`/api/builder/projects/${p.id}/agents/mount`, { permission_mode: "yolo" })).status).toBe(400);
    const r = await t.patch(`/api/builder/projects/${p.id}/agents/mount`, { permission_mode: "manual" });
    expect(r.body.permission_mode).toBe("manual");
    expect((await view(t, p.id, "coordinator")).permission_mode).toBe("bypassPermissions");   // the others keep their own
    await t.say(p.id, "again", "mount"); await t.b.runtime.idle();
    expect(t.calls[1]).toMatchObject({ permissionMode: "manual", permissionPromptTool: "mcp__hub__permission_prompt", allowedTools: ["mcp__hub"] });
    expect(t.calls[1]!.appendSystemPrompt).toContain("Permission mode: ask permissions");
    expect(JSON.parse(readFileSync(t.calls[1]!.mcpConfig!, "utf8")).mcpServers.hub.env.HUB_BUILDER_ASKS).toBe("1");
  });

  test("the app project's deny rules hold in every mode; new threads start on bypass or the coordinator's mode", async () => {
    for (const m of ["bypassPermissions", "auto", "acceptEdits", "manual", "plan"] as const)
      expect(permissionOpts({ permission_mode: m }, { kind: "self-app" }).disallowedTools).toEqual(SELF_APP_DENY);
    expect(permissionOpts({ permission_mode: "bypassPermissions", is_coordinator: 1 }, { kind: "self-app" }).disallowedTools).toEqual([...SELF_APP_DENY, ...COORD_DENY]);
    expect(permissionOpts({ permission_mode: "bypassPermissions", is_coordinator: 1 }, { kind: "normal" } as any).disallowedTools).toEqual(COORD_DENY);
    expect(permissionOpts({ permission_mode: "bypassPermissions", is_coordinator: 0 }, { kind: "normal" } as any).disallowedTools).toBeUndefined();
    const { t, p } = await setup();
    expect((await t.post(`/api/builder/projects/${p.id}/agents`, { name: "Mine" })).body.permission_mode).toBe("bypassPermissions");
    expect((await t.post(`/api/builder/projects/${p.id}/agents`, { name: "Careful", permission_mode: "plan" })).body.permission_mode).toBe("plan");
    await t.patch(`/api/builder/projects/${p.id}/agents/coordinator`, { permission_mode: "acceptEdits" });
    await t.tool(p.id, "coordinator", "open_thread", { name: "Helper" });
    expect((await view(t, p.id, "helper")).permission_mode).toBe("acceptEdits");
  });
});

describe("Allow cards", () => {
  test("Allow once while the run waits: the call goes ahead, the card says so, the same call later asks again", async () => {
    process.env.HUB_PERMISSION_WAIT_MS = "5000";
    let got = "";
    const t = await makeBuilder({ script: async (_o, n) => { if (n === 1) got = await permissionPrompt({ tool_name: "Bash", input: { command: "npm test" } }, apiFor(t, p.id, "mount")); } });
    const p = await t.newProject();
    await t.tool(p.id, "coordinator", "open_thread", { name: "Mount" });
    await t.patch(`/api/builder/projects/${p.id}/agents/mount`, { permission_mode: "manual" });
    const th = `builder:${p.id}:mount`;
    await t.say(p.id, "run the tests", "mount");
    await until(() => cards(t, th).length === 1);
    const card = cards(t, th)[0]!;
    expect(card).toMatchObject({ kind: "question", text: "May I run a command?", meta: { permission: { tool: "Bash", detail: "npm test", always: "Allow all commands in this thread" } } });
    expect((await view(t, p.id, "mount")).status).toBe("waiting");
    expect(t.fh.board.at(-1)).toMatchObject({ status: "waiting_owner", title: "Mount: May I run a command?", body: "npm test" });
    expect((await t.post(`/api/builder/permissions/${card.id}`, { decision: "maybe" })).status).toBe(400);
    expect((await t.post(`/api/builder/permissions/${card.id}`, { decision: "once" })).status).toBe(200);
    await t.b.runtime.idle();
    expect(JSON.parse(got)).toEqual({ behavior: "allow", updatedInput: { command: "npm test" } });
    expect(t.b.store.message(card.id)!.meta).toMatchObject({ answered: 1, answer: "Allow once", decision: "once", used: 1 });
    expect(t.fh.board.at(-1)!.status).toBe("done");
    expect(t.calls).toHaveLength(1);                                    // nothing to wake: the run carried on
    expect((await t.post(`/api/builder/permissions/${card.id}`, { decision: "once" })).status).toBe(409);
    const again = await t.tool(p.id, "mount", "permission_prompt", { tool_name: "Bash", input: { command: "npm test" } });
    expect(again.body.result.reply).toBeNull();                         // once means once
  });

  test("nobody answers: the agent is told to end its turn; a later Allow is delivered, wakes it, and covers the retry", async () => {
    process.env.HUB_PERMISSION_WAIT_MS = "150";
    const { t, p, th } = await setup("manual");
    const out = JSON.parse(await permissionPrompt({ tool_name: "Write", input: { file_path: "/x/a.txt", content: "hi" } }, apiFor(t, p.id, "mount")));
    expect(out.behavior).toBe("deny");
    expect(out.message).toContain("End your turn");
    const card = cards(t, th)[0]!;
    await t.post(`/api/builder/permissions/${card.id}`, { decision: "always" });
    await t.b.runtime.idle();
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]!.prompt).toContain("The owner allowed you to write a file: /x/a.txt (and all file edits from now on in this thread)");
    // "Always" covers the edit tools together, in this thread only.
    expect((await t.tool(p.id, "mount", "permission_prompt", { tool_name: "Edit", input: { file_path: "/x/b.txt" } })).body.result.reply).toEqual({ behavior: "allow" });
    expect((await t.tool(p.id, "mount", "permission_prompt", { tool_name: "Bash", input: { command: "ls" } })).body.result.reply).toBeNull();
    await t.patch(`/api/builder/projects/${p.id}/agents/coordinator`, { permission_mode: "manual" });
    expect((await t.tool(p.id, "coordinator", "permission_prompt", { tool_name: "Edit", input: { file_path: "/x/b.txt" } })).body.result.reply).toBeNull();
  });

  test("Don't allow, and a typed reply instead of a tap, both come back as no", async () => {
    const { t, p, th } = await setup("acceptEdits");
    // Accept edits: edits go through even if Claude Code asks (e.g. after the owner switched mid-run).
    expect((await t.tool(p.id, "mount", "permission_prompt", { tool_name: "Edit", input: { file_path: "a" } })).body.result.reply).toEqual({ behavior: "allow" });
    const a = (await t.tool(p.id, "mount", "permission_prompt", { tool_name: "WebFetch", input: { url: "https://example.com" } })).body.result;
    await t.post(`/api/builder/permissions/${a.id}`, { decision: "deny" });
    const r1 = (await t.tool(p.id, "mount", "permission_status", { id: a.id })).body.result.reply;
    expect(r1.behavior).toBe("deny");
    expect(r1.message).toContain("The owner said no");
    expect(t.b.store.message(a.id)!.meta.answer).toBe("Don't allow");
    const b = (await t.tool(p.id, "mount", "permission_prompt", { tool_name: "Bash", input: { command: "rm -rf build" } })).body.result;
    await t.say(p.id, "No, leave build alone and just run the tests", "mount");
    const r2 = (await t.tool(p.id, "mount", "permission_status", { id: b.id })).body.result.reply;
    expect(r2.behavior).toBe("deny");
    expect(r2.message).toContain("The owner wrote in the thread");
    expect(cards(t, th).every(m => m.meta.answered)).toBe(true);
  });

  test("plan mode: Build switches the thread's mode and starts it building; Keep planning sends it back", async () => {
    const { t, p, th } = await setup("plan");
    await t.say(p.id, "plan the mount", "mount"); await t.b.runtime.idle();
    expect(t.calls[0]!.appendSystemPrompt).toContain("Permission mode: plan");
    const a = (await t.tool(p.id, "mount", "permission_prompt", { tool_name: "ExitPlanMode", input: { plan: "1. Sketch\n2. Print" } })).body.result;
    expect(cards(t, th).at(-1)).toMatchObject({ text: "Ready to start building?", meta: { permission: { tool: "ExitPlanMode", detail: "1. Sketch\n2. Print" } } });
    await t.post(`/api/builder/permissions/${a.id}`, { decision: "deny" });
    await t.b.runtime.idle();
    expect(t.calls).toHaveLength(2);
    expect(t.calls[1]!.prompt).toContain("The owner wants more planning");
    expect(t.calls[1]!.permissionMode).toBe("plan");
    const b = (await t.tool(p.id, "mount", "permission_prompt", { tool_name: "ExitPlanMode", input: { plan: "1. Sketch\n2. Print\n3. Test" } })).body.result;
    await t.post(`/api/builder/permissions/${b.id}`, { decision: "once", mode: "bypassPermissions" });
    expect((await t.tool(p.id, "mount", "permission_status", { id: b.id })).body.result.reply.message).toContain("The owner approved the plan");
    await t.b.runtime.idle();
    expect(t.calls).toHaveLength(3);
    expect(t.calls[2]).toMatchObject({ permissionMode: "bypassPermissions" });
    expect(t.calls[2]!.prompt).toContain("The owner approved your plan. Build it now (permission mode: bypass permissions)");
    expect(t.b.store.message(b.id)!.meta.answer).toBe("Build (bypass permissions)");
  });
});
