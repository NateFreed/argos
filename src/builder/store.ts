// Builder's own tables (projects, agents, runs) and its view of the shared `messages` table.
// `messages` belongs to v1-core (src/threads): new messages go through its addMessage(); the rest of this
// file only reads the contract's columns (and rewrites `meta` on cards Builder itself posted).

import type { Database } from "bun:sqlite";
import { addMessage as coreAddMessage } from "../threads";
import type { SessionMode } from "../claude/modes";

export type Project = {
  id: string; name: string; dir: string;
  /** Where agents start. Normally the project dir; for this app's own project it is the worktrees folder, never the repo itself. */
  workdir: string;
  status: "active" | "archived";
  description: string; instructions: string;
  kind: "normal" | "self-app";
  created_at: number;
};
export type Model = "haiku" | "sonnet" | "opus" | "fable";
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export const MODELS: readonly Model[] = ["fable", "opus", "sonnet", "haiku"];
export const EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];
/** The icons the owner may give a thread (names in public/core/icons.js). */
export const AGENT_ICONS: readonly string[] = ["folder", "doc", "book", "cube", "cpu", "gear", "spark", "bars", "mail", "cal", "list", "camera", "photo", "bell", "pin", "flag", "link", "people", "cap", "school", "search", "wave", "mic", "speaker", "phone", "clock", "sun", "moon", "eye", "pencil"];
/** A valid icon value: a name from AGENT_ICONS, or a single emoji. Returns it cleaned, or null if it isn't one. */
export function cleanIcon(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  if (AGENT_ICONS.includes(t)) return t;
  if (!t || t.length > 32) return null;
  const parts = [...new Intl.Segmenter("en", { granularity: "grapheme" }).segment(t)];
  return parts.length === 1 && /\p{Extended_Pictographic}/u.test(t) ? t : null;
}
/** Each agent's permission mode: the shared list in src/claude/modes.ts, bypass by default. */
export type PermissionMode = SessionMode;
export type AgentStatus = "idle" | "working" | "paused" | "stopped" | "done";
export type Agent = {
  project: string; id: string; name: string; role: string; task: string; hue: number;
  status: AgentStatus; session_id: string | null; model: Model;
  /** --effort for its runs; null: the model's default. */
  effort: Effort | null;
  /** Its runs' permission mode. */
  permission_mode: PermissionMode;
  cursor: number; created_at: number; last_run_at: number | null; is_coordinator: number;
  /** The owner's pick for this thread: a name from AGENT_ICONS or one emoji; null: the initials. */
  icon: string | null;
};
export type Msg = {
  id: number; thread: string; role: "owner" | "agent" | "system"; author: string | null; text: string;
  via: "typed" | "voice" | null; engine: "nuc" | "claude" | null;
  kind: "text" | "question" | "proposal" | "file" | "status"; meta: any; created_at: number;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS builder_projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, dir TEXT NOT NULL, workdir TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active', description TEXT NOT NULL DEFAULT '', instructions TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'normal', created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS builder_agents (
  project TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL DEFAULT '', task TEXT NOT NULL DEFAULT '',
  hue INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'idle', session_id TEXT,
  model TEXT NOT NULL DEFAULT 'sonnet', cursor INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
  last_run_at INTEGER, is_coordinator INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project, id)
);
CREATE TABLE IF NOT EXISTS builder_runs (
  id INTEGER PRIMARY KEY, project TEXT NOT NULL, agent TEXT NOT NULL, started_at INTEGER NOT NULL,
  ended_at INTEGER, ok INTEGER, cost_usd REAL, error TEXT, hops INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS builder_usage (k TEXT PRIMARY KEY, v TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS builder_runs_started ON builder_runs (started_at);
`;

export const COORDINATOR = "coordinator";
export const threadOf = (project: string, agent: string = COORDINATOR) =>
  agent === COORDINATOR ? `builder:${project}` : `builder:${project}:${agent}`;
export function parseThread(t: string): { project: string; agent: string } | null {
  const m = /^builder:([a-z0-9][a-z0-9-]*)(?::([a-z0-9][a-z0-9-]*))?$/.exec(t);
  return m ? { project: m[1]!, agent: m[2] ?? COORDINATOR } : null;
}
export const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);

const parseMeta = (m: unknown) => { if (typeof m !== "string" || !m) return null; try { return JSON.parse(m); } catch { return null; } };
const rowToMsg = (r: any): Msg => ({ ...r, meta: parseMeta(r.meta) });

export class Store {
  constructor(public db: Database, private now: () => number = Date.now, private publish: (kind: string, id?: string | number | null) => void = () => {}) {
    db.exec(SCHEMA);
    const cols = new Set((db.query("PRAGMA table_info(builder_agents)").all() as { name: string }[]).map(c => c.name));
    if (!cols.has("effort")) db.exec("ALTER TABLE builder_agents ADD COLUMN effort TEXT");
    if (!cols.has("icon")) db.exec("ALTER TABLE builder_agents ADD COLUMN icon TEXT");
    if (!cols.has("permission_mode")) db.exec("ALTER TABLE builder_agents ADD COLUMN permission_mode TEXT NOT NULL DEFAULT 'bypassPermissions'");
  }

  // ---- projects
  project(id: string): Project | null { return (this.db.query("SELECT * FROM builder_projects WHERE id = $id").get({ id }) as Project) ?? null; }
  projects(includeArchived = false): Project[] {
    return this.db.query(`SELECT * FROM builder_projects ${includeArchived ? "" : "WHERE status = 'active'"} ORDER BY created_at, id`).all() as Project[];
  }
  addProject(p: Omit<Project, "created_at" | "status"> & { status?: Project["status"] }): Project {
    this.db.query(`INSERT INTO builder_projects (id, name, dir, workdir, status, description, instructions, kind, created_at)
      VALUES ($id, $name, $dir, $workdir, $status, $description, $instructions, $kind, $now)`)
      .run({ ...p, status: p.status ?? "active", now: this.now() });
    this.publish("builder", p.id);
    return this.project(p.id)!;
  }
  patchProject(id: string, f: Partial<Pick<Project, "name" | "description" | "instructions" | "status">>): Project | null {
    const cur = this.project(id); if (!cur) return null;
    const n = { ...cur, ...f };
    this.db.query("UPDATE builder_projects SET name=$name, description=$description, instructions=$instructions, status=$status WHERE id=$id").run(n);
    this.publish("builder", id);
    return this.project(id);
  }

  // ---- agents
  agent(project: string, id: string): Agent | null { return (this.db.query("SELECT * FROM builder_agents WHERE project=$project AND id=$id").get({ project, id }) as Agent) ?? null; }
  agents(project: string): Agent[] { return this.db.query("SELECT * FROM builder_agents WHERE project=$project ORDER BY is_coordinator DESC, created_at, id").all({ project }) as Agent[]; }
  allActiveAgents(): Agent[] {
    return this.db.query(`SELECT a.* FROM builder_agents a JOIN builder_projects p ON p.id = a.project
      WHERE p.status = 'active' AND a.status NOT IN ('stopped','paused')`).all() as Agent[];
  }
  findAgent(project: string, ref: string): Agent | null {
    const r = ref.trim().toLowerCase();
    if (!r) return null;
    const direct = this.agent(project, r === "co" || r === "lead" ? COORDINATOR : r);
    if (direct) return direct;
    return this.agents(project).find(a => a.name.toLowerCase() === r || slug(a.name) === slug(r)) ?? null;
  }
  addAgent(a: { project: string; id?: string; name: string; role?: string; task?: string; model?: Agent["model"]; effort?: Effort | null; permission_mode?: PermissionMode; coordinator?: boolean }): Agent {
    const all = this.agents(a.project);
    let id = a.coordinator ? COORDINATOR : (a.id ?? slug(a.name)) || "agent";
    if (id === COORDINATOR && !a.coordinator) id = "helper";
    let n = 2; const base = id;
    while (all.some(x => x.id === id)) id = `${base}-${n++}`;
    const used = new Set(all.filter(x => x.status !== "stopped").map(x => x.hue));
    let hue = a.coordinator ? 1 : 2;
    while (used.has(hue) && hue < 6) hue++;
    this.db.query(`INSERT INTO builder_agents (project, id, name, role, task, hue, status, model, effort, permission_mode, cursor, created_at, is_coordinator)
      VALUES ($project, $id, $name, $role, $task, $hue, 'idle', $model, $effort, $mode, $cursor, $now, $co)`)
      .run({ project: a.project, id, name: a.name.slice(0, 60), role: (a.role ?? "").slice(0, 300), task: (a.task ?? "").slice(0, 500), hue, model: a.model ?? (a.coordinator ? "opus" : "sonnet"), effort: a.effort ?? null, mode: a.permission_mode ?? "bypassPermissions",
        cursor: this.lastMessageId(), now: this.now(), co: a.coordinator ? 1 : 0 });
    this.publish("builder", a.project);
    return this.agent(a.project, id)!;
  }
  setAgent(project: string, id: string, f: Partial<Pick<Agent, "status" | "session_id" | "cursor" | "task" | "model" | "effort" | "last_run_at" | "role" | "name" | "icon" | "permission_mode">>): void {
    const cur = this.agent(project, id); if (!cur) return;
    const n = { ...cur, ...f };
    this.db.query("UPDATE builder_agents SET status=$status, session_id=$session_id, cursor=$cursor, task=$task, model=$model, effort=$effort, last_run_at=$last_run_at, role=$role, name=$name, icon=$icon, permission_mode=$permission_mode WHERE project=$project AND id=$id").run(n);
    this.publish("builder", project);
  }

  // ---- usage: the plan limits (key "limits", one for the whole account) and each agent's context fill ("ctx:<project>/<agent>"), as the last run reported them
  setUsage(k: string, v: unknown): void {
    this.db.query("INSERT INTO builder_usage (k, v, at) VALUES ($k,$v,$at) ON CONFLICT(k) DO UPDATE SET v=$v, at=$at").run({ k, v: JSON.stringify(v), at: this.now() });
  }
  usage<T>(k: string): (T & { at: number }) | null {
    const r = this.db.query("SELECT v, at FROM builder_usage WHERE k=$k").get({ k }) as { v: string; at: number } | null;
    if (!r) return null;
    try { return { ...JSON.parse(r.v), at: r.at }; } catch { return null; }
  }

  // ---- runs
  startRun(project: string, agent: string, hops: number): number {
    return Number(this.db.query("INSERT INTO builder_runs (project, agent, started_at, hops) VALUES ($project,$agent,$now,$hops)").run({ project, agent, now: this.now(), hops }).lastInsertRowid);
  }
  endRun(id: number, ok: boolean, cost?: number, error?: string) {
    this.db.query("UPDATE builder_runs SET ended_at=$now, ok=$ok, cost_usd=$cost, error=$error WHERE id=$id").run({ id, now: this.now(), ok: ok ? 1 : 0, cost: cost ?? null, error: error ?? null });
  }
  /** Runs the last process never finished (it stopped or crashed mid-run). Returns how many. */
  closeOpenRuns(error: string): number {
    return this.db.query("UPDATE builder_runs SET ended_at=$now, ok=0, error=$error WHERE ended_at IS NULL").run({ now: this.now(), error }).changes;
  }
  runsSince(t: number): number { return (this.db.query("SELECT count(*) n FROM builder_runs WHERE started_at >= $t").get({ t }) as { n: number }).n; }

  // ---- messages (the shared table; columns as in the contract)
  lastMessageId(): number { return (this.db.query("SELECT coalesce(max(id),0) m FROM messages").get() as { m: number } | null)?.m ?? 0; }
  /** Through core's addMessage: validation, the search index and the "threads" event. Never wakes by itself (Builder wakes agents itself). */
  addMessage(m: { thread: string; role: Msg["role"]; author?: string | null; text: string; via?: Msg["via"]; engine?: Msg["engine"]; kind?: Msg["kind"]; meta?: unknown }): Msg {
    const r = coreAddMessage(m.thread, {
      text: m.text, role: m.role, author: m.author ?? undefined, via: m.via ?? null, engine: m.engine ?? null, kind: m.kind ?? "text",
      meta: m.meta === undefined ? undefined : m.meta, wake: false,
    });
    if ("error" in r) throw new Error(`message not stored: ${r.error}`);
    return rowToMsg({ ...r, meta: r.meta ? JSON.stringify(r.meta) : null });
  }
  message(id: number): Msg | null { const r = this.db.query("SELECT * FROM messages WHERE id=$id").get({ id }); return r ? rowToMsg(r) : null; }
  setMeta(id: number, patch: Record<string, unknown>): Msg | null {
    const cur = this.message(id); if (!cur) return null;
    this.db.query("UPDATE messages SET meta=$meta WHERE id=$id").run({ id, meta: JSON.stringify({ ...(cur.meta ?? {}), ...patch }) });
    this.publish("threads", cur.thread);
    return this.message(id);
  }
  /** Newest `limit` messages of a thread, oldest first. */
  thread(thread: string, o: { before?: number; limit?: number } = {}): Msg[] {
    const rows = this.db.query("SELECT * FROM messages WHERE thread=$thread AND ($before IS NULL OR id < $before) ORDER BY id DESC LIMIT $limit")
      .all({ thread, before: o.before ?? null, limit: Math.min(o.limit ?? 60, 200) });
    return rows.map(rowToMsg).reverse();
  }
  /** Every relay row (agent to agent) in a project, any thread, oldest first. */
  relays(project: string, o: { limit?: number } = {}): Msg[] {
    const rows = this.db.query(`SELECT * FROM messages WHERE (thread = $c OR thread LIKE $like) AND json_extract(meta,'$.relay') IS NOT NULL ORDER BY id DESC LIMIT $limit`)
      .all({ c: threadOf(project), like: `builder:${project}:%`, limit: o.limit ?? 100 });
    return rows.map(rowToMsg).reverse();
  }
  lastMessage(thread: string): Msg | null {
    const r = this.db.query("SELECT * FROM messages WHERE thread=$thread AND role != 'system' ORDER BY id DESC LIMIT 1").get({ thread }); return r ? rowToMsg(r) : null;
  }
  /** Is anything in the inbox worth a run? Quiet notes (meta.quiet) wait for the next run without causing one. */
  hasWork(a: Agent): boolean { return this.inbox(a).some(m => !m.meta?.quiet); }
  /** What an agent has not yet been shown: The owner's messages, relays addressed to it, and system deliveries. */
  inbox(a: Agent): Msg[] {
    const rows = this.db.query("SELECT * FROM messages WHERE thread=$thread AND id > $cursor ORDER BY id").all({ thread: threadOf(a.project, a.id), cursor: a.cursor }).map(rowToMsg);
    return rows.filter(m => m.role === "owner" || (m.meta?.relay && m.meta.relay.to === a.id && m.author !== a.id) || (m.role === "system" && m.meta?.deliver === true));
  }
  /** An earlier Allow from the owner that covers this call: "always" for the tool (edit tools count as one) in this thread, or an unused "once" for
      exactly this input (or for the tool's next call, when they answered after the run had stopped waiting). */
  permissionGrant(thread: string, family: string, hash: string): Msg | null {
    const r = this.db.query(`SELECT * FROM messages WHERE thread=$thread AND kind='question' AND json_extract(meta,'$.permission.family') = $family
      AND (json_extract(meta,'$.decision') = 'always' OR (json_extract(meta,'$.decision') = 'once' AND coalesce(json_extract(meta,'$.used'),0) = 0 AND (json_extract(meta,'$.permission.hash') = $hash OR json_extract(meta,'$.late') = 1)))
      ORDER BY id DESC LIMIT 1`).get({ thread, family, hash });
    return r ? rowToMsg(r) : null;
  }
  openQuestions(thread: string): Msg[] {
    return this.db.query(`SELECT * FROM messages WHERE thread=$thread AND kind='question' AND coalesce(json_extract(meta,'$.answered'),0) = 0 ORDER BY id`).all({ thread }).map(rowToMsg);
  }
  openProposals(project: string): Msg[] {
    return this.db.query(`SELECT * FROM messages WHERE thread=$thread AND kind='proposal' AND json_extract(meta,'$.state') = 'pending' ORDER BY id`).all({ thread: threadOf(project) }).map(rowToMsg);
  }
}
