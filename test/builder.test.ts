import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { makeBuilder } from "./builder-helpers";
import { resetLimitForTests } from "../src/claude/limit";

const msgs = (t: Awaited<ReturnType<typeof makeBuilder>>, thread: string) => t.b.store.thread(thread);

describe("projects", () => {
  test("creates a project under ~/Projects with a coordinator, and refuses odd folders", async () => {
    const t = await makeBuilder();
    const p = await t.newProject("Bike light");
    expect(p.id).toBe("bike-light");
    expect(p.dir).toBe(join(t.root, "Projects", "bike-light"));
    expect(existsSync(p.dir)).toBe(true);
    expect(p.agents.map((a: any) => a.id)).toEqual(["coordinator"]);
    expect(p.agents[0].thread).toBe("builder:bike-light");
    expect((await t.post("/api/builder/projects", { name: "x", folder: "../etc" })).status).toBe(400);
    expect((await t.post("/api/builder/projects", { name: "x", folder: "a/b" })).status).toBe(400);
    expect((await t.post("/api/builder/projects", { name: "" })).status).toBe(400);
    const again = await t.newProject("Bike light");
    expect(again.id).toBe("bike-light-2");
  });

  test("the app's own project exists, works from the worktrees folder, and carries the rule", async () => {
    const t = await makeBuilder();
    const list = (await t.get("/api/builder/projects")).projects;
    const nuc = list.find((p: any) => p.id === "self-app");
    expect(nuc.name).toBe("Argos (this app)");
    expect(nuc.kind).toBe("self-app");
    expect(nuc.dir.endsWith("argos")).toBe(true);
    expect(nuc.workdir.endsWith("argos-wt")).toBe(true);
    for (const phrase of ["Never edit", "worktree", "Never restart", "propose_merge", "Merge <branch> and restart the hub?"]) expect(nuc.instructions).toContain(phrase);
    // the rule can't be edited away
    const r = await t.patch("/api/builder/projects/self-app", { instructions: "be nice" });
    expect(r.body.instructions).toContain("Never restart");
  });
});

describe("running agents", () => {
  test("The owner's message runs Claude in the project folder, bypassing permissions, and the reply lands in the thread", async () => {
    const t = await makeBuilder();
    const p = await t.newProject();
    await t.say(p.id, "Start with a sketch of the mount");
    await t.b.runtime.idle();
    expect(t.calls).toHaveLength(1);
    const o = t.calls[0]!;
    expect(o.cwd).toBe(p.dir);
    expect(o.permissionMode).toBe("bypassPermissions");
    expect(o.sessionId).toBeUndefined();
    expect(o.prompt).toContain("Start with a sketch of the mount");
    expect(o.appendSystemPrompt).toContain("Bike light");
    const cfg = JSON.parse(readFileSync(o.mcpConfig!, "utf8"));
    expect(cfg.mcpServers.hub.env.HUB_BUILDER_AGENT).toBe("coordinator");
    expect(cfg.mcpServers.hub.env.HUB_BUILDER_PROJECT).toBe("bike-light");
    expect(cfg.mcpServers.hub.args).toContain("builder");
    const th = msgs(t, "builder:bike-light");
    expect(th.map(m => m.role)).toEqual(["owner", "agent"]);
    expect(th[1]!.text).toBe("ok 1");
    expect(th[1]!.engine).toBe("claude");
    // the session resumes next time
    await t.say(p.id, "And the clamp?");
    await t.b.runtime.idle();
    expect(t.calls[1]!.sessionId).toBe("sess-1");
    expect(t.calls[1]!.prompt).not.toContain("sketch");
    expect(t.calls[1]!.prompt).toContain("And the clamp?");
  });

  test("coordinators stay available: no background jobs or Claude subagents, a short run limit, and the role says so; threads keep theirs", async () => {
    const t = await makeBuilder();
    const p = await t.newProject();
    await t.say(p.id, "Run the test build");
    await t.b.runtime.idle();
    const c = t.calls[0]!;
    expect(c.env).toMatchObject({ CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" });
    expect(c.disallowedTools).toEqual(expect.arrayContaining(["Agent", "Task", "Workflow", "Monitor"]));
    expect(c.timeoutMs).toBe(5 * 60_000);
    expect(c.appendSystemPrompt).toContain("Your job is to stay available to them");
    expect(c.appendSystemPrompt).toContain("Never sleep, poll or loop yourself");
    await t.tool(p.id, "coordinator", "open_thread", { name: "Build Watcher", role: "watches the build", task: "Start the build and watch it" });
    await t.b.runtime.idle();
    const w = t.calls.find(o => o.prompt.includes("Start the build"))!;
    expect(w.env?.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBeUndefined();
    expect(w.disallowedTools ?? []).not.toContain("Agent");
    expect(w.timeoutMs).toBe(30 * 60_000);
    expect(w.appendSystemPrompt).toContain("report the moments that matter");
  });

  test("a coordinator that runs past its limit is stopped, told to hand the work to a thread, and doesn't loop", async () => {
    const t = await makeBuilder({ script: o => (o.timeoutMs === 5 * 60_000 ? { ok: false, text: "", error: "timed out" } : undefined) });
    const p = await t.newProject();
    await t.say(p.id, "Watch the build");
    await t.b.runtime.idle();
    expect(t.calls).toHaveLength(2);                                   // stopped, then woken once with the note
    expect(t.calls[1]!.prompt).toContain("hand the rest to a thread");
    const notes = msgs(t, "builder:bike-light").filter(m => m.meta?.coord_timeout && !m.meta?.deliver);
    expect(notes[0]!.text).toContain("stopped it to keep it free for you");
    expect(notes[1]!.text).toContain("carries on when you message it");
    expect(msgs(t, "builder:bike-light").some(m => m.text.includes("stopped with an error"))).toBe(false);
  });

  test("the app project's agents get deny rules and the worktrees folder", async () => {
    const t = await makeBuilder();
    await t.say("self-app", "Make the button bigger");
    await t.b.runtime.idle();
    expect(t.calls[0]!.cwd.endsWith("argos-wt")).toBe(true);
    expect(t.calls[0]!.disallowedTools).toContain("Bash(systemctl:*)");
    expect(t.calls[0]!.appendSystemPrompt).toContain("Never restart");
  });

  test("a message that arrives mid-run waits for the next run; never two at once", async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    let concurrent = 0, peak = 0;
    const t = await makeBuilder({ script: async (_o, n) => { concurrent++; peak = Math.max(peak, concurrent); if (n === 1) await gate; concurrent--; } });
    const p = await t.newProject();
    await t.say(p.id, "one");
    await Bun.sleep(20);
    await t.say(p.id, "two");
    await t.say(p.id, "three");
    expect(t.calls).toHaveLength(1);
    expect((await t.get("/api/builder/projects/bike-light")).agents[0].status).toBe("working");
    release();
    await t.b.runtime.idle();
    expect(peak).toBe(1);
    expect(t.calls).toHaveLength(2);
    expect(t.calls[1]!.prompt).toContain("two");
    expect(t.calls[1]!.prompt).toContain("three");
    expect((await t.get("/api/builder/projects/bike-light")).agents[0].status).toBe("idle");
  });

  test("a failed run says so in the thread and the agent goes back to idle", async () => {
    const t = await makeBuilder({ script: () => ({ ok: false, error: "boom", text: "" }) });
    const p = await t.newProject();
    await t.say(p.id, "go");
    await t.b.runtime.idle();
    const last = msgs(t, "builder:bike-light").at(-1)!;
    expect(last.role).toBe("system");
    expect(last.text).toContain("boom");
    expect((await t.get("/api/builder/projects/bike-light")).agents[0].status).toBe("idle");
  });

  test("a lost session restarts with a recap instead of failing", async () => {
    let n = 0;
    const t = await makeBuilder({ script: o => { n++; if (n === 2 && o.sessionId) return { ok: false, error: "No conversation found with session ID", text: "" }; } });
    const p = await t.newProject();
    await t.say(p.id, "first"); await t.b.runtime.idle();
    await t.say(p.id, "second"); await t.b.runtime.idle();
    expect(t.calls).toHaveLength(3);
    expect(t.calls[2]!.sessionId).toBeUndefined();
    expect(t.calls[2]!.prompt).toContain("could not be resumed");
    expect(msgs(t, "builder:bike-light").at(-1)!.role).toBe("agent");
  });

  test("Claude paused: nothing runs, one note is left, and the message runs when it is unpaused", async () => {
    const t = await makeBuilder();
    const p = await t.newProject();
    t.fh.settings.claude_paused = true;
    await t.say(p.id, "hello"); await t.b.runtime.idle();
    await t.say(p.id, "hello again"); await t.b.runtime.idle();
    expect(t.calls).toHaveLength(0);
    const notes = msgs(t, "builder:bike-light").filter(m => m.role === "system");
    expect(notes).toHaveLength(1);
    expect(notes[0]!.text).toContain("paused");
    t.fh.settings.claude_paused = false;
    t.b.runtime.wakeAll(); await t.b.runtime.idle();
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]!.prompt).toContain("hello again");
  });

  test("Claude's plan limit: one note says until when, messages wait, and the agent carries on after the reset by itself", async () => {
    const t = await makeBuilder({ script: (_o, n) => n === 1
      ? { ok: false, text: "", error: "rate_limit: You've hit your 5-hour limit · resets 6:20pm (America/Chicago)", limitResetAt: t.clock.now + 600_000 }
      : undefined });
    const p = await t.newProject();
    await t.say(p.id, "build the login page"); await t.b.runtime.idle();
    await t.say(p.id, "and the lid"); await t.b.runtime.idle();
    expect(t.calls).toHaveLength(1);
    const sys = msgs(t, "builder:bike-light").filter(m => m.role === "system");
    expect(sys.some(m => m.text.includes("stopped with an error"))).toBe(false);
    expect(sys.filter(m => m.meta?.blocked === "limit")).toHaveLength(1);
    expect(sys.find(m => m.meta?.blocked === "limit")!.text).toContain("plan limit is used up until");
    // Another agent's wake before the reset doesn't run either, even after a hub restart (the limit is saved).
    t.clock.now += 300_000;
    resetLimitForTests();                 // the hub's memory of it is gone; the db still has it
    t.b.runtime.wakeAll(); await t.b.runtime.idle();
    expect(t.calls).toHaveLength(1);
    // After the reset (the runtime's timer calls wake): the first run's messages come again, with the note.
    t.clock.now += 400_000;
    t.b.runtime.wake(p.id, "coordinator"); await t.b.runtime.idle();
    expect(t.calls).toHaveLength(2);
    expect(t.calls[1]!.prompt).toContain("build the login page");
    expect(t.calls[1]!.prompt).toContain("and the lid");
    expect(t.calls[1]!.prompt).toContain("plan limit stopped this run partway");
    expect(msgs(t, "builder:bike-light").at(-1)!.role).toBe("agent");
  });

  test("no daily run cap: every message runs", async () => {
    const t = await makeBuilder();
    const p = await t.newProject();
    for (let i = 0; i < 40; i++) { await t.say(p.id, `step ${i}`); await t.b.runtime.idle(); }
    expect(t.calls).toHaveLength(40);
    expect(msgs(t, "builder:bike-light").some(m => m.role === "system")).toBe(false);
  });

  test("The owner's message through core's thread API wakes the agent; wake:false does not", async () => {
    // stand-in for core's POST /api/threads/:thread/messages
    const t = await makeBuilder({
      core: async (req, store) => {
        const u = new URL(req.url);
        if (req.method === "POST" && u.pathname.startsWith("/api/threads/")) {
          const body: any = await req.json();
          return Response.json(store.addMessage({ thread: decodeURIComponent(u.pathname.split("/")[3]!), role: "owner", text: body.text, via: body.via }));
        }
        return new Response("{}", { status: 404 });
      },
    });
    const p = await t.newProject();
    const send = (thread: string, body: any) => t.inner.handle(new Request(`http://127.0.0.1/api/threads/${encodeURIComponent(thread)}/messages`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
    await send("builder:bike-light", { text: "typed", via: "typed" });
    await t.b.runtime.idle();
    expect(t.calls).toHaveLength(1);
    await send("builder:bike-light", { text: "spoken", via: "voice", wake: false });
    await t.b.runtime.idle();
    expect(t.calls).toHaveLength(1);
    // and not for other sectors' threads
    await send("secretary", { text: "hi" });
    await t.b.runtime.idle();
    expect(t.calls).toHaveLength(1);
  });

  test("stopped agents never run; pausing the coordinator pauses the team", async () => {
    const t = await makeBuilder();
    const p = await t.newProject();
    const h = (await t.post(`/api/builder/projects/${p.id}/agents`, { name: "UI", role: "screens" })).body;
    expect(h.id).toBe("ui");
    expect((await t.patch(`/api/builder/projects/${p.id}/agents/coordinator`, { status: "stopped" })).status).toBe(400);
    await t.patch(`/api/builder/projects/${p.id}/agents/coordinator`, { status: "paused" });
    const view = await t.get(`/api/builder/projects/${p.id}`);
    expect(view.agents.map((a: any) => a.status)).toEqual(["paused", "paused"]);
    await t.say(p.id, "anyone?", "ui"); await t.b.runtime.idle();
    expect(t.calls).toHaveLength(0);
    await t.patch(`/api/builder/projects/${p.id}/agents/coordinator`, { status: "idle" });
    await t.b.runtime.idle();
    expect(t.calls).toHaveLength(1);            // UI's waiting message ran
    await t.patch(`/api/builder/projects/${p.id}/agents/ui`, { status: "stopped" });
    await t.say(p.id, "gone?", "ui"); await t.b.runtime.idle();
    expect(t.calls).toHaveLength(1);
  });
});

describe("the team", () => {
  test("the coordinator opens threads itself (no card): with a task it starts at once, without one it waits", async () => {
    const t = await makeBuilder();
    const p = await t.newProject();
    const r = await t.tool(p.id, "coordinator", "open_thread", { name: "CAD", role: "models the parts", task: "Model the clamp", model: "opus" });
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).toContain("Opened CAD");
    expect((await t.tool(p.id, "coordinator", "open_thread", { name: "Slides", role: "builds the deck" })).status).toBe(200);
    await t.b.runtime.idle();
    const view = await t.get(`/api/builder/projects/${p.id}`);
    expect(view.agents.map((a: any) => [a.id, a.model])).toEqual([["coordinator", "opus"], ["cad", "opus"], ["slides", "sonnet"]]);
    expect(view.agents[1].hue).not.toBe(view.agents[2].hue);
    const runs = t.calls.filter(c => c.prompt.includes("Model the clamp"));
    expect(runs).toHaveLength(1);
    expect(runs[0]!.appendSystemPrompt).toContain("You are a helper");
    expect(runs[0]!.model).toBe("opus");
    expect(t.calls.some(c => c.appendSystemPrompt?.includes("You are Slides"))).toBe(false);   // waits for instructions
    const co = msgs(t, "builder:bike-light");
    expect(co.filter(m => m.kind === "proposal")).toHaveLength(0);
    expect(co.filter(m => m.meta?.opened).map(m => m.text)).toEqual(["Opened CAD", "Opened Slides"]);
    expect(t.fh.board).toHaveLength(0);
  });

  test("only the coordinator opens threads, and at most 12 stay open", async () => {
    const t = await makeBuilder();
    const p = await t.newProject();
    await t.post(`/api/builder/projects/${p.id}/agents`, { name: "UI" });
    expect((await t.tool(p.id, "ui", "open_thread", { name: "x" })).status).toBe(403);
    for (let i = 0; i < 11; i++) expect((await t.tool(p.id, "coordinator", "open_thread", { name: `T${i}` })).status).toBe(200);
    expect((await t.tool(p.id, "coordinator", "open_thread", { name: "Over" })).status).toBe(400);
    expect((await t.post(`/api/builder/projects/${p.id}/agents`, { name: "Mine" })).body.error).toBe("team_full");
  });

  test("any agent can notify the owner: opens its thread, urgent maps to the high kind, 6 an hour", async () => {
    const t = await makeBuilder();
    const p = await t.newProject();
    await t.tool(p.id, "coordinator", "open_thread", { name: "Watcher" });
    expect((await t.tool(p.id, "watcher", "notify_owner", {})).status).toBe(400);
    expect((await t.tool(p.id, "watcher", "notify_owner", { text: "the build finished" })).status).toBe(200);
    const n = t.fh.notices.at(-1);
    expect(n).toMatchObject({ kind: "job-finished", title: "Watcher", body: "the build finished", url: `/#/builder/${p.id}/watcher` });
    await t.tool(p.id, "watcher", "notify_owner", { text: "the build failed", urgent: true });
    expect(t.fh.notices.at(-1).kind).toBe("agent-waiting");
    for (let i = 0; i < 4; i++) await t.tool(p.id, "watcher", "notify_owner", { text: "x" + i });
    expect((await t.tool(p.id, "watcher", "notify_owner", { text: "too many" })).status).toBe(429);
  });

  test("the coordinator closes finished threads; not while working or waiting on the owner", async () => {
    const t = await makeBuilder();
    const p = await t.newProject();
    await t.tool(p.id, "coordinator", "open_thread", { name: "Scout" });
    await t.tool(p.id, "coordinator", "open_thread", { name: "Asker" });
    expect((await t.tool(p.id, "scout", "close_thread", { thread: "asker" })).status).toBe(403);
    t.b.store.setAgent(p.id, "scout", { status: "working" });
    expect((await t.tool(p.id, "coordinator", "close_thread", { thread: "scout" })).status).toBe(409);
    t.b.store.setAgent(p.id, "scout", { status: "idle" });
    await t.tool(p.id, "asker", "ask_owner", { question: "Which one?" });
    expect((await t.tool(p.id, "coordinator", "close_thread", { thread: "asker" })).status).toBe(409);
    expect((await t.tool(p.id, "coordinator", "close_thread", { thread: "coordinator" })).status).toBe(404);
    expect((await t.tool(p.id, "coordinator", "close_thread", { thread: "Scout", note: "merged" })).status).toBe(200);
    expect(t.b.store.agent(p.id, "scout")!.status).toBe("stopped");
  });

  test("model and effort are set per thread, independent of the coordinator", async () => {
    const t = await makeBuilder();
    const p = await t.newProject();
    await t.post(`/api/builder/projects/${p.id}/agents`, { name: "Scout", model: "haiku" });
    await t.patch(`/api/builder/projects/${p.id}/agents/coordinator`, { model: "fable", effort: "medium" });
    await t.patch(`/api/builder/projects/${p.id}/agents/scout`, { effort: "high" });
    await t.patch(`/api/builder/projects/${p.id}/agents/scout`, { effort: "ultra", model: "gpt" });   // ignored
    t.calls.length = 0;
    await t.say(p.id, "plan it"); await t.say(p.id, "look", "scout"); await t.b.runtime.idle();
    const byAgent = Object.fromEntries(t.calls.map(c => [c.appendSystemPrompt!.includes("You are Scout") ? "scout" : "coordinator", [c.model, c.effort]]));
    expect(byAgent).toEqual({ coordinator: ["fable", "medium"], scout: ["haiku", "high"] });
    await t.patch(`/api/builder/projects/${p.id}/agents/coordinator`, { effort: null });
    expect((await t.get(`/api/builder/projects/${p.id}`)).agents[0]).toMatchObject({ model: "fable", effort: null });
  });

  test("a card from before (Approve helpers) still works when the owner taps it", async () => {
    const t = await makeBuilder();
    const p = await t.newProject();
    const card = t.b.store.addMessage({ thread: "builder:bike-light", role: "agent", author: "coordinator", text: "Approve 1 helper?", engine: "claude", kind: "proposal", meta: { type: "helpers", helpers: [{ name: "CAD", role: "r", task: "Model the clamp" }], state: "pending" } });
    expect((await t.post(`/api/builder/proposals/${card.id}/approve`)).body.created).toEqual(["cad"]);
    await t.b.runtime.idle();
    expect(t.calls.some(c => c.prompt.includes("Model the clamp"))).toBe(true);
  });

  test("agents message each other through tools, the chatter is stored and folded into the coordinator's feed", async () => {
    const t = await makeBuilder();
    const p = await t.newProject();
    await t.post(`/api/builder/projects/${p.id}/agents`, { name: "UI" });
    await t.post(`/api/builder/projects/${p.id}/agents`, { name: "API" });
    t.calls.length = 0;
    const r = await t.tool(p.id, "ui", "send_to_agent", { to: "API", text: "What's the shape of /lists?" });
    expect(r.status).toBe(200);
    await t.b.runtime.idle();
    expect(t.calls[0]!.prompt).toContain("[From UI] What's the shape of /lists?");
    const apiThread = msgs(t, "builder:bike-light:api");
    expect(apiThread[0]).toMatchObject({ role: "agent", author: "ui", meta: { relay: { from: "ui", to: "api" } } });
    // The owner can read it in API's thread, and the coordinator's chat gets it as team chatter
    const th = await t.get(`/api/builder/projects/${p.id}/thread?agent=coordinator`);
    expect(th.feed.map((m: any) => m.text)).toContain("What's the shape of /lists?");
    // a helper reports back; "done" marks it
    await t.tool(p.id, "api", "report_to_coordinator", { text: "Shape is {items:[]}", done: true });
    expect(t.b.store.agent(p.id, "api")!.status).not.toBe("stopped");
    expect((await t.tool(p.id, "coordinator", "report_to_coordinator", { text: "x" })).status).toBe(400);
    expect((await t.tool(p.id, "ui", "send_to_agent", { to: "nobody", text: "x" })).status).toBe(404);
    expect((await t.tool(p.id, "ui", "send_to_agent", { to: "ui", text: "x" })).status).toBe(400);
  });

  test("a chain of agents replying to each other stops at the hop limit", async () => {
    let t!: Awaited<ReturnType<typeof makeBuilder>>;
    t = await makeBuilder({
      maxHops: 6,
      script: async o => {
        // every agent immediately answers the other one
        const me = o.mcpConfig!.includes("ping") ? "ping" : "pong";
        await t.tool("loop", me, "send_to_agent", { to: me === "ping" ? "pong" : "ping", text: "your turn" });
      },
    });
    await t.post("/api/builder/projects", { name: "Loop" });
    await t.post("/api/builder/projects/loop/agents", { name: "ping" });
    await t.post("/api/builder/projects/loop/agents", { name: "pong" });
    t.calls.length = 0;
    await t.say("loop", "start", "ping");
    await t.b.runtime.idle();
    // The owner's message = hop 0 (ping runs), then pong (1), ping (2) ... the 7th send is refused
    expect(t.calls.length).toBe(7);
    const refused = t.b.store.thread("builder:loop:ping").concat(t.b.store.thread("builder:loop:pong")).filter(m => m.meta?.relay);
    expect(refused.length).toBe(6);
    expect(Math.max(...refused.map(m => m.meta.hops))).toBe(6);
  });

  test("ask_owner: a question card, a waiting_owner board item, the agent shows as waiting; answering resolves everything and wakes it", async () => {
    const t = await makeBuilder();
    const p = await t.newProject();
    await t.tool(p.id, "coordinator", "ask_owner", { question: "Black or white PLA?", options: ["Black", "White"], detail: "140 g of black left" });
    const q = msgs(t, "builder:bike-light").find(m => m.kind === "question")!;
    expect(q.meta.options).toEqual(["Black", "White"]);
    expect(t.fh.board[0]).toMatchObject({ status: "waiting_owner", project: "bike-light" });
    const view = await t.get(`/api/builder/projects/${p.id}`);
    expect(view.agents[0].status).toBe("waiting");
    expect(view.waiting[0].text).toBe("Black or white PLA?");
    expect((await t.get("/api/builder/overview")).decisions[0]).toMatchObject({ project: "bike-light", text: "Black or white PLA?" });
    await t.post(`/api/builder/questions/${q.id}/answer`, { text: "Black" });
    await t.b.runtime.idle();
    expect(t.fh.board[0]!.status).toBe("done");
    expect(t.fh.comments[0]!.text).toBe("Black");
    expect(t.calls.at(-1)!.prompt).toContain("[The owner] Black");
    expect((await t.get(`/api/builder/projects/${p.id}`)).agents[0].status).toBe("idle");
    expect((await t.post(`/api/builder/questions/${q.id}/answer`, { text: "again" })).status).toBe(409);
  });

  test("typing a reply in the thread also answers the open question", async () => {
    const t = await makeBuilder();
    const p = await t.newProject();
    await t.tool(p.id, "coordinator", "ask_owner", { question: "Which port?" });
    await t.say(p.id, "use 8080");
    await t.b.runtime.idle();
    expect(t.fh.board[0]!.status).toBe("done");
    expect(t.b.store.openQuestions("builder:bike-light")).toHaveLength(0);
  });

  test("project tasks and tiles go through core's lists; unproposed tiles are marked as proposals", async () => {
    const t = await makeBuilder();
    const p = await t.newProject();
    const a = await t.tool(p.id, "coordinator", "project_tasks", { action: "add", title: "Order the parts" });
    expect(t.fh.tasks[0]).toMatchObject({ title: "Order the parts", project: "bike-light", kind: "coordinator" });
    expect((await t.tool(p.id, "coordinator", "project_tasks", { action: "list" })).body.result[0].title).toBe("Order the parts");
    await t.tool(p.id, "coordinator", "project_tasks", { action: "done", id: a.body.result.id });
    expect(t.fh.tasks[0]!.status).toBe("done");
    expect((await t.tool(p.id, "coordinator", "project_tasks", { action: "done", id: 999 })).status).toBe(404);
    await t.tool(p.id, "coordinator", "add_tile", { kind: "checklist", title: "Release", data: { items: [] } });
    await t.tool(p.id, "coordinator", "add_tile", { kind: "note", title: "Asked", data: {}, asked_by_owner: true });
    expect(t.fh.tiles[0]).toMatchObject({ place: "project:bike-light", proposed: true, lifetime: "today" });
    expect(t.fh.tiles[1]).toMatchObject({ proposed: false, lifetime: "permanent" });
    expect((await t.tool(p.id, "coordinator", "add_tile", { kind: "bogus", title: "x", data: {} })).status).toBe(400);
  });

  test("unknown or stopped agents can't use tools", async () => {
    const t = await makeBuilder();
    const p = await t.newProject();
    expect((await t.tool(p.id, "ghost", "list_agents")).status).toBe(404);
    expect((await t.tool("nope", "coordinator", "list_agents")).status).toBe(404);
    expect((await t.tool(p.id, "coordinator", "list_agents")).body.result[0].id).toBe("coordinator");
  });
});

describe("board items for Builder", () => {
  test("a board item tagged with a project wakes its coordinator; others wake nobody", async () => {
    const t = await makeBuilder();
    const p = await t.newProject();
    t.fh.board.push({ id: 10, from_sector: "secretary", to_sector: "builder", title: "Contact form before Friday", body: "ownerpage", status: "new", project: p.id });
    t.fh.board.push({ id: 11, from_sector: "secretary", to_sector: "builder", title: "Something vague", body: "", status: "new", project: null });
    await t.b.pollBoard(); await t.b.runtime.idle();
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]!.prompt).toContain("Contact form before Friday");
    expect(t.fh.board.find(b => b.id === 10)!.status).toBe("working");
    expect(t.fh.board.find(b => b.id === 11)!.status).toBe("new");
  });
});

describe("files from Drop", () => {
  test("a file the owner sends to a project wakes the coordinator and says where it is", async () => {
    const t = await makeBuilder();
    const p = await t.newProject();
    expect(t.b.projectDir(p.id)).toBe(p.dir);
    expect(t.b.projectDir("nope")).toBeNull();
    const m = t.b.store.addMessage({ thread: "builder:bike-light", role: "owner", text: "sketch.jpg", kind: "file", meta: { drop_id: 1, name: "sketch.jpg", dest: "project:bike-light" } });
    await t.b.onOwnerMessage(m.thread, m);
    await t.b.runtime.idle();
    expect(t.calls[0]!.prompt).toContain("drop/sketch.jpg");
  });
});

describe("voice on a project: The owner talks to the thread's Claude", () => {
  test("his words go into the thread, it runs now with the voice note, and the answer comes back to be read aloud", async () => {
    const t = await makeBuilder();
    const p = await t.newProject();
    t.calls.length = 0;
    const r = await t.b.runtime.askByVoice(p.id, "coordinator", "Find printable bench models", new AbortController().signal);
    expect(r).toEqual({ ok: true, text: `ok ${t.calls.length}` });
    expect(t.calls[0]!.prompt).toContain("[The owner, by voice] Find printable bench models");
    expect(t.calls[0]!.prompt).toContain("read aloud");
    expect(t.calls[0]!.model).toBe("opus");
    expect(msgs(t, "builder:bike-light").slice(-2)).toMatchObject([
      { role: "owner", via: "voice", text: "Find printable bench models" },
      { role: "agent", via: "voice", engine: "claude", text: r.ok ? r.text : "" },
    ]);
    await t.b.runtime.idle();
    expect(t.calls).toHaveLength(1);   // consumed: no second run for the same words
  });

  test("paused: The owner hears why and their words wait in the thread", async () => {
    const t = await makeBuilder();
    const p = await t.newProject();
    t.fh.settings.claude_paused = true;
    const r = await t.b.runtime.askByVoice(p.id, "coordinator", "Status?", new AbortController().signal);
    expect(r).toMatchObject({ ok: false, reason: "blocked" });
    expect(msgs(t, "builder:bike-light").at(-1)).toMatchObject({ role: "owner", via: "voice", text: "Status?" });
  });

  test("a long answer: voice stops waiting, the run carries on and its answer lands in the thread", async () => {
    let release = () => {};
    const t = await makeBuilder({ script: () => new Promise(res => { release = () => res({ text: "Here are three models." }); }) });
    const p = await t.newProject();
    const r = await t.b.runtime.askByVoice(p.id, "coordinator", "Search everything", new AbortController().signal, 30);
    expect(r).toMatchObject({ ok: false, reason: "timeout" });
    release(); await t.b.runtime.idle();
    const last = msgs(t, "builder:bike-light").at(-1)!;
    expect(last).toMatchObject({ role: "agent", text: "Here are three models." });
    expect(last.via).toBeNull();
  });
});
