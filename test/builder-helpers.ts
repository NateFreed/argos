// Set-up for the Builder tests: an in-memory db with a copy of core's `messages` table (the
// contract's columns), a fake Host standing in for core's board, tasks, tiles and settings, and
// a fake runner standing in for Claude Code.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCoreTables } from "../src/core/schema";
import { setCtx } from "../src/core/ctx";
import { openDb } from "../src/db";
import { resetLimitForTests } from "../src/claude/limit";
import { registerBuilder, type BuilderOptions } from "../src/builder/index";
import type { BoardItem, Host, Settings, TaskRow, TileIn } from "../src/builder/host";
import type { RunOpts, RunResult } from "../src/builder/agents";

export function fakeHost() {
  const s: Settings = { claude_paused: false, box_name: "Argos", user_name: "The owner" };
  const board: BoardItem[] = [];
  const comments: { id: number; text: string; author: string }[] = [];
  const tasks: (TaskRow & { project: string })[] = [];
  const tiles: TileIn[] = [];
  const notices: any[] = [];
  const events: string[] = [];
  const host: Host = {
    async settings() { return { ...s }; },
    async boardCreate(i) { const it = { id: board.length + 1, created_at: 0, ...i } as BoardItem; board.push(it); return it; },
    async boardUpdate(id, p) { Object.assign(board.find(b => b.id === id)!, p); },
    async boardComment(id, text, author) { comments.push({ id, text, author }); },
    async boardList(q) { return board.filter(b => (!q.to || b.to_sector === q.to) && (!q.status || b.status === q.status)); },
    async tasks(project) { return tasks.filter(t => t.project === project); },
    async taskAdd(project, t) { const row = { id: tasks.length + 1, title: t.title, note: t.note, status: "open", kind: t.owner ?? null, source_ref: `builder:${project}`, project }; tasks.push(row); return row; },
    async taskPatch(id, p) { Object.assign(tasks.find(t => t.id === id)!, p); },
    async tileAdd(t) { if (t.kind === "bogus") return null; tiles.push(t); return { id: tiles.length }; },
    async files() { return []; },
    publish(k, id) { events.push(`${k}:${id ?? ""}`); },
    async notify(n) { notices.push(n); },
  };
  return { host, settings: s, board, comments, tasks, tiles, notices, events };
}

export type Script = (o: RunOpts, n: number) => Promise<Partial<RunResult> | void> | Partial<RunResult> | void;

export async function makeBuilder(over: BuilderOptions & { script?: Script; core?: (req: Request, store: import("../src/builder/store").Store) => Promise<Response> } = {}) {
  resetLimitForTests();
  const db = openDb(":memory:");
  createCoreTables(db);
  setCtx({ db, now: () => clock.now, tz: "America/Chicago", log: () => {} });
  const clock = { now: 1_800_000_000_000 };
  const root = mkdtempSync(join(tmpdir(), "builder-test-"));
  const fh = fakeHost();
  const calls: RunOpts[] = [];
  let sess = 0;
  const run = async (o: RunOpts): Promise<RunResult> => {
    calls.push(o);
    const extra = (await over.script?.(o, calls.length)) ?? {};
    return { sessionId: o.sessionId ?? `sess-${++sess}`, text: `ok ${calls.length}`, ok: true, ...extra };
  };
  let storeRef: any;
  const inner = { handle: async (req: Request): Promise<Response> => over.core ? over.core(req, storeRef) : new Response("{}", { status: 404 }) };
  const { core: _c, script: _s, ...opts } = over;
  const b = registerBuilder(inner, db, {
    host: fh.host, run, now: () => clock.now, tz: "America/Chicago", log: () => {}, projectsRoot: join(root, "Projects"),
    selfApp: { dir: join(root, "Projects", "argos"), workdir: join(root, "Projects", "argos-wt") },
    background: false, allowedHosts: ["argos.example.ts.net"], dataDir: join(root, "data"), hubUrl: "http://127.0.0.1:1", retryMs: 3_600_000, ...opts,
  });
  storeRef = b.store;
  const req = (method: string, path: string, body?: unknown) =>
    inner.handle(new Request(`http://127.0.0.1:11500${path}`, {
      method, headers: { "Content-Type": "application/json", Host: "argos.example.ts.net", Origin: "https://argos.example.ts.net", "Sec-Fetch-Site": "same-origin" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
  const get = async (path: string) => (await req("GET", path)).json() as Promise<any>;
  const post = async (path: string, body: unknown = {}) => { const r = await req("POST", path, body); return { status: r.status, body: await r.json() as any }; };
  const patch = async (path: string, body: unknown = {}) => { const r = await req("PATCH", path, body); return { status: r.status, body: await r.json() as any }; };
  /** The owner types in a thread (through the Builder route, which wakes the agent). */
  const say = (project: string, text: string, agent = "coordinator") => post(`/api/builder/projects/${project}/message`, { agent, text });
  /** An agent calls one of its tools (what the MCP process does). */
  const tool = (project: string, agent: string, name: string, args: Record<string, unknown> = {}) => post(`/api/builder/agent/${name}`, { project, agent, ...args });
  const newProject = async (name = "Bike light") => (await post("/api/builder/projects", { name })).body;
  return { db, b, fh, calls, clock, root, inner, get, post, patch, say, tool, newProject, req };
}
