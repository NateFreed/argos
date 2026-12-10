// The Builder as Claude Projects: artifacts (with versions), the owner's own threads, renaming and
// reopening threads, the agent's checklist, auto-compaction, and the project's notebook.

import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeBuilder } from "./builder-helpers";
import { recoverInterrupted } from "../src/builder/index";
import { AGENT_ICONS } from "../src/builder/store";

type T = Awaited<ReturnType<typeof makeBuilder>>;
const msgs = (t: T, thread: string) => t.b.store.thread(thread);
async function project(t: T) {
  const p = await t.newProject();
  await t.tool(p.id, "coordinator", "open_thread", { name: "Pantry grid redesign with a darker theme for evenings", role: "UI" });
  return { p, thread: (await t.get(`/api/builder/projects/${p.id}`)).agents[1] };
}

describe("artifacts", () => {
  test("a share makes one card; sharing the same file again adds a version, and v1 stays as it was", async () => {
    const t = await makeBuilder();
    const { p, thread: th } = await project(t);
    mkdirSync(join(p.dir, "mock"), { recursive: true });
    const file = join(p.dir, "mock", "grid.html");
    writeFileSync(file, "<h1>light</h1>");
    const r1 = await t.tool(p.id, th.id, "share_artifact", { path: "mock/grid.html", title: "Dark pantry grid" });
    expect(r1.status).toBe(200);
    writeFileSync(file, "<h1>dark</h1>");
    const r2 = await t.tool(p.id, th.id, "share_artifact", { path: file, title: "Dark pantry grid", note: "Dark by default" });
    expect(JSON.stringify(r2.body)).toContain("v2");
    const r3 = await t.tool(p.id, th.id, "share_artifact", { path: "mock/grid.html", title: "Dark pantry grid" });
    expect(JSON.stringify(r3.body)).toContain("hasn't changed");

    const tm = msgs(t, th.thread);
    expect(tm.filter(m => m.meta?.artifact)).toHaveLength(1);
    expect(tm.find(m => m.meta?.artifact)).toMatchObject({ kind: "file", role: "agent", author: th.id, meta: { artifact: { v: 1, kind: "html", path: "mock/grid.html", title: "Dark pantry grid" } } });
    expect(tm.filter(m => m.meta?.artifact_update).map(m => [m.text, m.meta.artifact_update.v, m.meta.artifact_update.note])).toEqual([["Updated Dark pantry grid to v2", 2, "Dark by default"]]);

    const list = (await t.get(`/api/builder/projects/${p.id}/artifacts`)).artifacts;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ title: "Dark pantry grid", kind: "html", agent: th.id, made_by: null });
    expect(list[0].versions.map((v: any) => [v.n, v.note])).toEqual([[1, ""], [2, "Dark by default"]]);
    expect(await (await t.req("GET", list[0].versions[0].url)).text()).toBe("<h1>light</h1>");
    expect(await (await t.req("GET", list[0].versions[1].url)).text()).toBe("<h1>dark</h1>");
    // Sharing doesn't wake anyone.
    expect(t.calls).toHaveLength(0);
  });

  test("a subagent's artifact says so; text kinds and images come from the extension", async () => {
    const t = await makeBuilder();
    const { p, thread: th } = await project(t);
    writeFileSync(join(p.dir, "why.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");
    writeFileSync(join(p.dir, "notes.md"), "# Notes");
    writeFileSync(join(p.dir, "shot.png"), new Uint8Array([137, 80, 78, 71]));
    expect((await t.tool(p.id, th.id, "share_artifact", { path: "why.svg", title: "Why 6 PM flips the date", made_by: "subagent" })).status).toBe(200);
    expect((await t.tool(p.id, "coordinator", "share_artifact", { path: "notes.md", title: "Notes" })).status).toBe(200);
    expect((await t.tool(p.id, "coordinator", "share_artifact", { path: "shot.png", title: "Shot" })).status).toBe(200);
    const list = (await t.get(`/api/builder/projects/${p.id}/artifacts`)).artifacts;
    expect(Object.fromEntries(list.map((a: any) => [a.title, [a.kind, a.made_by, a.agent]]))).toEqual({
      "Why 6 PM flips the date": ["svg", "subagent", th.id], Notes: ["markdown", null, "coordinator"], Shot: ["image", null, "coordinator"],
    });
    expect(msgs(t, `builder:${p.id}`).filter(m => m.meta?.artifact).map(m => m.text)).toEqual(["Notes", "Shot"]);
  });

  test("only files inside the project folder: no paths out, no symlinks out, no dotfiles, no odd kinds", async () => {
    const t = await makeBuilder();
    const p = await t.newProject();
    const outside = join(t.root, "secret.html");
    writeFileSync(outside, "<p>no</p>");
    symlinkSync(outside, join(p.dir, "link.html"));
    mkdirSync(join(p.dir, ".git"), { recursive: true });
    writeFileSync(join(p.dir, ".git", "x.html"), "x");
    writeFileSync(join(p.dir, ".env.md"), "TOKEN=1");
    writeFileSync(join(p.dir, "model.stl"), "solid");
    mkdirSync(join(p.dir, "dir.html"));
    const share = (path: string) => t.tool(p.id, "coordinator", "share_artifact", { path, title: "x" });
    for (const bad of [outside, "../secret.html", "link.html", ".git/x.html", ".env.md", "model.stl", "dir.html", "missing.html", ""]) {
      const r = await share(bad);
      expect([bad, r.status]).toEqual([bad, 400]);
    }
    expect((await t.get(`/api/builder/projects/${p.id}/artifacts`)).artifacts).toHaveLength(0);
  });

  test("served walled off: pages run in a sandbox with no network; text is plain text; downloads are attachments", async () => {
    const t = await makeBuilder();
    const p = await t.newProject();
    writeFileSync(join(p.dir, "app.html"), "<script>1</script>");
    writeFileSync(join(p.dir, "plan.md"), "# Plan");
    await t.tool(p.id, "coordinator", "share_artifact", { path: "app.html", title: "App" });
    await t.tool(p.id, "coordinator", "share_artifact", { path: "plan.md", title: "Plan" });
    const [plan, app] = (await t.get(`/api/builder/projects/${p.id}/artifacts`)).artifacts;
    const page = await t.req("GET", app.versions[0].url);
    const csp = page.headers.get("content-security-policy")!;
    expect(page.headers.get("content-type")).toStartWith("text/html");
    expect(csp).toStartWith("sandbox allow-scripts;");
    expect(csp).not.toContain("allow-same-origin");
    expect(csp).toContain("connect-src 'none'");
    // Named, not 'self': in a sandboxed page 'self' is opaque and would block the hub's own panel.
    expect(csp).toEndWith("frame-ancestors https://argos.example.ts.net http://argos.example.ts.net");
    expect(page.headers.get("x-frame-options")).toBeNull();
    const odd = await t.inner.handle(new Request(`http://127.0.0.1:11500${app.versions[0].url}`, { headers: { host: "evil.example; script-src *" } }));
    expect(odd.headers.get("content-security-policy")).not.toContain("evil");
    expect(page.headers.get("cache-control")).toContain("immutable");
    const md = await t.req("GET", plan.versions[0].url);
    expect(md.headers.get("content-type")).toStartWith("text/plain");
    expect(md.headers.get("content-security-policy")).toContain("sandbox");
    const dl = await t.req("GET", app.versions[0].url + "?download=1");
    expect(dl.headers.get("content-disposition")).toStartWith("attachment");
    expect(dl.headers.get("content-type")).toBe("application/octet-stream");
    // Unknown versions, ids and other projects' artifacts aren't served.
    const other = await t.newProject("Other");
    expect((await t.req("GET", app.versions[0].url.replace("/v/1/", "/v/2/"))).status).toBe(404);
    expect((await t.req("GET", app.versions[0].url.replace(`/projects/${p.id}/`, `/projects/${other.id}/`))).status).toBe(404);
    expect((await t.req("GET", `/api/builder/projects/${p.id}/artifacts/999/v/1/x.html`)).status).toBe(404);
  });

  test("the agents are told to make artifacts, and how a subagent marks its own", async () => {
    const t = await makeBuilder();
    const p = await t.newProject();
    await t.say(p.id, "go");
    await t.b.runtime.idle();
    expect(t.calls[0]!.appendSystemPrompt).toContain("share_artifact {path, title}");
    expect(t.calls[0]!.appendSystemPrompt).toContain("made_by \"subagent\"");
    const { tools } = await import("../src/builder/mcp-tools");
    expect(tools.find(x => x.name === "share_artifact")!.description).toContain("If you are a subagent");
  });
});

describe("threads", () => {
  test("The owner opens a thread themselves: a marker in the coordinator's chat and a note it reads next time, without waking it", async () => {
    const t = await makeBuilder();
    const p = await t.newProject();
    const name = "Try a darker pantry grid for the evening, with a toggle";
    const r = await t.post(`/api/builder/projects/${p.id}/agents`, { name, task: "Make the grid dark", model: "sonnet", effort: "low" });
    expect(r.status).toBe(201);
    expect(r.body.name).toBe(name);
    await t.b.runtime.idle();
    const co = msgs(t, `builder:${p.id}`);
    expect(co.find(m => m.meta?.opened)).toMatchObject({ text: `You opened ${name}`, meta: { opened: r.body.id, by: "owner" } });
    expect(co.find(m => m.meta?.deliver)!.text).toContain("Make the grid dark");
    expect(t.calls.map(c => c.prompt)).toEqual([expect.stringContaining("Make the grid dark")]);   // only the new thread ran
    expect(t.calls[0]).toMatchObject({ model: "sonnet", effort: "low" });
    // The note waits for the coordinator's next run; resuming the team doesn't run it for the note alone.
    t.b.runtime.wakeAll(); await t.b.runtime.idle();
    expect(t.calls).toHaveLength(1);
    await t.say(p.id, "how's it going?"); await t.b.runtime.idle();
    expect(t.calls[1]!.prompt).toContain("The owner opened a thread themselves");
    expect(t.calls[1]!.prompt).toContain("how's it going?");
  });

  test("a restart mid-run: the thread goes back to idle, says so, and resumes on its own (twice at most in 30 min)", async () => {
    const t = await makeBuilder();
    const p = await t.newProject();
    await t.tool(p.id, "coordinator", "open_thread", { name: "Calendar builder" });
    const st = t.b.store;
    const cut = () => { for (const a of ["coordinator", "calendar-builder"]) { st.setAgent(p.id, a, { status: "working" }); st.startRun(p.id, a, 0); } };
    // What a restart leaves behind: agents still marked working, runs never ended.
    cut();
    expect(recoverInterrupted(st)).toBe(2);
    expect(st.agents(p.id).map(a => a.status)).toEqual(["idle", "idle"]);
    expect(t.db.query("SELECT count(*) n FROM builder_runs WHERE ended_at IS NULL").get()).toEqual({ n: 0 });
    expect(msgs(t, `builder:${p.id}:calendar-builder`).filter(m => m.meta?.interrupted)).toHaveLength(1);
    expect(msgs(t, `builder:${p.id}`).some(m => m.meta?.deliver && m.text.includes("Calendar builder (id calendar-builder) was cut off"))).toBe(true);
    expect(recoverInterrupted(st)).toBe(0);                // only once per restart
    t.b.runtime.wakeAll(); await t.b.runtime.idle();
    expect(t.calls).toHaveLength(2);                       // both resume by themselves
    expect(t.calls.every(c => c.prompt.includes("cut off when the hub restarted"))).toBe(true);
    // A second cut-off still resumes; a third within 30 minutes waits for a message.
    cut(); recoverInterrupted(st); t.calls.length = 0; t.b.runtime.wakeAll(); await t.b.runtime.idle();
    expect(t.calls).toHaveLength(2);
    cut(); recoverInterrupted(st); t.calls.length = 0; t.b.runtime.wakeAll(); await t.b.runtime.idle();
    expect(t.calls).toHaveLength(0);
    expect(msgs(t, `builder:${p.id}:calendar-builder`).filter(m => m.meta?.interrupted).at(-1)?.text ?? "").toContain("again");
    await t.say(p.id, "carry on", "calendar-builder"); await t.b.runtime.idle();
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]!.prompt).toContain("carry on");
  });

  test("names up to 60 characters; rename; close and reopen keep the history", async () => {
    const t = await makeBuilder();
    const p = await t.newProject();
    const long = "x".repeat(80);
    const r = await t.tool(p.id, "coordinator", "open_thread", { name: long });
    expect(JSON.stringify(r.body)).toContain("x".repeat(60) + " (id");
    const id = (await t.get(`/api/builder/projects/${p.id}`)).agents[1].id;
    await t.patch(`/api/builder/projects/${p.id}/agents/${id}`, { name: "Grid" });
    await t.say(p.id, "hello", id);
    await t.b.runtime.idle();
    await t.patch(`/api/builder/projects/${p.id}/agents/${id}`, { status: "stopped" });
    expect((await t.say(p.id, "still there?", id)).status).toBe(404);
    const back = await t.patch(`/api/builder/projects/${p.id}/agents/${id}`, { status: "idle" });
    expect(back.body).toMatchObject({ name: "Grid", status: "idle" });
    expect(msgs(t, `builder:${p.id}:${id}`).map(m => m.text)).toContain("hello");
    expect((await t.patch(`/api/builder/projects/${p.id}/agents/coordinator`, { name: "Boss" })).body.name).toBe("Boss");
    expect((await t.get(`/api/builder/projects/${p.id}`)).agents[0]).toMatchObject({ id: "coordinator", name: "Boss", coordinator: true });
    expect((await t.patch(`/api/builder/projects/${p.id}/agents/coordinator`, { name: "  " })).body.name).toBe("Coordinator");
  });

  test("rename a project; give a thread an icon (a listed name or one emoji), clear it, refuse anything else", async () => {
    const t = await makeBuilder();
    const p = await t.newProject();
    expect((await t.patch(`/api/builder/projects/${p.id}`, { name: "Garden shed" })).body.name).toBe("Garden shed");
    const url = `/api/builder/projects/${p.id}/agents/coordinator`;
    expect((await t.patch(url, { icon: "cube" })).body.icon).toBe("cube");
    expect((await t.patch(url, { icon: "🚀" })).body.icon).toBe("🚀");
    expect((await t.patch(url, { icon: "👩‍💻" })).body.icon).toBe("👩‍💻");
    for (const bad of ["🚀🚀", "ab", "<svg>", "rocket", "<script>", 5]) expect((await t.patch(url, { icon: bad })).status).toBe(400);
    expect((await t.get(`/api/builder/projects/${p.id}`)).agents[0].icon).toBe("👩‍💻");
    expect((await t.patch(url, { icon: null })).body.icon).toBe(null);
    for (const n of AGENT_ICONS) expect(readFileSync(join(import.meta.dir, "../public/core/icons.js"), "utf8")).toMatch(new RegExp(`\\b${n}:`));
  });

  test("the agent's checklist rides on its reply and shows live while it works; a compaction leaves a line in the thread", async () => {
    let seen: any = null;
    const t = await makeBuilder({
      script: async (o) => {
        o.onEvent?.({ type: "todos", todos: [{ text: "Find the bug", status: "completed" }, { text: "Fix it", status: "in_progress" }] });
        seen = (await t.get(`/api/builder/projects/bike-light`)).agents[0].todos;
        o.onEvent?.({ type: "compact", trigger: "auto", preTokens: 367000 });
        return { text: "Fixed." };
      },
    });
    const p = await t.newProject();
    await t.say(p.id, "fix it");
    await t.b.runtime.idle();
    expect(seen).toEqual([{ text: "Find the bug", status: "completed" }, { text: "Fix it", status: "in_progress" }]);
    const co = msgs(t, `builder:${p.id}`);
    expect(co.find(m => m.meta?.compacted)).toMatchObject({ role: "system", kind: "status", meta: { compacted: { trigger: "auto", pre_tokens: 367000 } } });
    expect(co.find(m => m.text === "Fixed.")!.meta.todos).toHaveLength(2);
    expect((await t.get(`/api/builder/projects/${p.id}`)).agents[0].todos).toBeNull();
  });
});

describe("notebook", () => {
  test("lists and reads the project's notes; nothing else", async () => {
    const t0 = await makeBuilder();
    const nb = join(t0.root, "notebook");
    const t = await makeBuilder({ notebookDir: nb });
    const p = await t.newProject();
    const dir = join(nb, "projects", p.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "plan.md"), "# Plan\n- one");
    writeFileSync(join(dir, ".hidden.md"), "no");
    writeFileSync(join(dir, "data.json"), "{}");
    writeFileSync(join(nb, "private.md"), "no");
    const list = await t.get(`/api/builder/projects/${p.id}/notebook`);
    expect(list.files.map((f: any) => f.name)).toEqual(["plan.md"]);
    expect((await t.get(`/api/builder/projects/${p.id}/notebook?file=plan.md`)).text).toBe("# Plan\n- one");
    for (const bad of ["../private.md", ".hidden.md", "data.json", "..%2Fprivate.md"]) {
      expect((await t.req("GET", `/api/builder/projects/${p.id}/notebook?file=${bad}`)).status).toBeGreaterThanOrEqual(400);
    }
    expect((await t.get(`/api/builder/projects/${p.id}/notebook`)).files).toHaveLength(1);
    expect(readFileSync(join(nb, "private.md"), "utf8")).toBe("no");
  });
});
