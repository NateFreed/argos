// How Builder reaches the rest of the hub. Everything goes through the data contract
// (V1-CONTRACT.md) rather than other builders' internals, so core can change underneath.
// The default Host calls the hub's own HTTP API in-process (`app.handle`), which also gives
// every change its event and notification (a `waiting_owner` board item notifies).

export type Settings = { claude_paused: boolean; box_name: string; user_name: string };
export type BoardItem = { id: number; from_sector: string; to_sector: string; title: string; body: string; status: string; project: string | null; agent?: string | null; created_at?: number };
export type TaskRow = { id: number; title: string; note?: string; status: string; kind?: string | null; source_ref?: string | null; created_at?: number };
export type TileIn = { place: string; kind: string; title: string; data: unknown; lifetime?: string; until_date?: string | null; added_by?: string; proposed?: boolean };

export interface Host {
  settings(): Promise<Settings>;
  boardCreate(i: { from_sector: string; to_sector: string; title: string; body: string; status: string; project: string; agent?: string }): Promise<BoardItem | null>;
  boardUpdate(id: number, patch: { status?: string; title?: string; body?: string }): Promise<void>;
  boardComment(id: number, text: string, author: string): Promise<void>;
  boardList(q: { to?: string; status?: string }): Promise<BoardItem[]>;
  tasks(project: string): Promise<TaskRow[]>;
  taskAdd(project: string, t: { title: string; note?: string; owner?: string; due_date?: string }): Promise<TaskRow | null>;
  taskPatch(id: number, patch: { status?: string; title?: string; note?: string }): Promise<void>;
  tileAdd(t: TileIn): Promise<{ id: number } | null>;
  /** Files Drop put in a project (GET /api/drop?dest=project:<id>); [] until Drop ships. */
  files(project: string): Promise<unknown[]>;
  publish(kind: string, id?: string | number | null): void;
  notify(n: { kind: "agent-waiting" | "job-finished"; title: string; body: string; url?: string; dedupeKey?: string }): Promise<void>;
}

type Handle = (req: Request) => Response | Promise<Response>;
const ORIGIN = "http://127.0.0.1";

export function coreHost(app: { handle: Handle }, log: (m: string) => void = () => {}): Host {
  async function call<T = any>(method: string, path: string, body?: unknown): Promise<T | null> {
    try {
      const res = await app.handle(new Request(ORIGIN + path, {
        method, headers: { "Content-Type": "application/json", Host: "127.0.0.1" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }));
      if (!res.ok) { log(`builder host ${method} ${path}: ${res.status}`); return null; }
      return (await res.json()) as T;
    } catch (e) { log(`builder host ${method} ${path} failed: ${e}`); return null; }
  }
  // `../events` is core's; load it when it exists (this file also runs before core is merged).
  let pub: ((k: string, id?: any) => void) | null = null;
  const evSpec = "../events";
  import(evSpec).then(m => { pub = typeof m.publish === "function" ? m.publish : null; }).catch(() => {});
  return {
    async settings() {
      const s = await call<any>("GET", "/api/settings/app");
      return {
        claude_paused: !!s?.claude_paused,
        box_name: String(s?.box_name ?? "Argos"), user_name: String(s?.user_name || "the owner"),
      };
    },
    async boardCreate(i) { return call<BoardItem>("POST", "/api/board", i); },
    async boardUpdate(id, patch) { await call("PATCH", `/api/board/${id}`, patch); },
    async boardComment(id, text, author) { await call("POST", `/api/board/${id}/comments`, { text, author }); },
    async boardList(q) {
      const p = new URLSearchParams(); if (q.to) p.set("to", q.to); if (q.status) p.set("status", q.status);
      const r = await call<any>("GET", `/api/board?${p}`);
      return Array.isArray(r) ? r : (r?.items ?? []);
    },
    async tasks(project) {
      const r = await call<any>("GET", "/api/tasks?sector=builder&status=all&limit=500");
      const rows: TaskRow[] = Array.isArray(r) ? r : (r?.tasks ?? []);
      return rows.filter(t => t.source_ref === `builder:${project}`);
    },
    async taskAdd(project, t) {
      return call<TaskRow>("POST", "/api/tasks", {
        title: t.title, note: t.note ?? "", sector: "builder", source: "agent", source_ref: `builder:${project}`,
        kind: t.owner ?? null, priority: "whenever", ...(t.due_date ? { due_date: t.due_date } : {}),
      });
    },
    async taskPatch(id, patch) {
      if (patch.status === "done") { await call("POST", `/api/tasks/${id}/done`, {}); const { status, ...rest } = patch; if (Object.keys(rest).length) await call("PATCH", `/api/tasks/${id}`, rest); }
      else await call("PATCH", `/api/tasks/${id}`, patch);
    },
    async tileAdd(t) { return call<{ id: number }>("POST", "/api/tiles", { ...t, proposed: t.proposed ? 1 : 0 }); },
    async files(project) {
      const r = await call<any>("GET", `/api/drop?dest=${encodeURIComponent("project:" + project)}`);
      return Array.isArray(r) ? r : (r?.files ?? r?.items ?? []);
    },
    publish(kind, id) {
      try { pub?.(kind, id ?? null); } catch {}
    },
    async notify(n) {
      try {
        const spec = "../notify/index";
        const m = await import(spec);
        await m.notify({ sector: "builder", ...n });
      } catch (e) { log(`builder notify skipped: ${e}`); }
    },
  };
}
