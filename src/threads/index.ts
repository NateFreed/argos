// Threads: every conversation with an agent. Thread ids: `secretary`, `study`,
// `builder:<project>` (the coordinator) and `builder:<project>:<agent>`.
// The leads wake an agent when the owner writes: they register a hook with setWakeHook().

import type { Router } from "../mail/http";
import { fail, json } from "../mail/http";
import { cleanText, getCtx } from "../core/ctx";
import { publish } from "../events";
import { indexDoc } from "../search";

export type Message = {
  id: number; thread: string; role: "owner" | "agent" | "system"; author: string; text: string;
  via: "typed" | "voice" | null; engine: "nuc" | "claude" | null; kind: string; meta: unknown; created_at: number;
};
type Row = Omit<Message, "meta"> & { meta: string | null };
const view = (r: Row): Message => ({ ...r, meta: r.meta ? JSON.parse(r.meta) : null });

export const MESSAGE_KINDS = ["text", "question", "proposal", "file", "status"] as const;
const THREAD_RE = /^(secretary|study|builder:[A-Za-z0-9][A-Za-z0-9._-]{0,47}(:[A-Za-z0-9][A-Za-z0-9._-]{0,47})?)$/;
export const validThread = (t: string) => THREAD_RE.test(t);
const MAX_TEXT = 6000;

export type WakeHook = (thread: string, message: Message) => void | Promise<void>;
let wakeHook: WakeHook | null = null;
/** The leads register this: it is called for each message that should wake an agent. */
export function setWakeHook(fn: WakeHook | null): void { wakeHook = fn; }

export function threadTitle(thread: string): string {
  if (thread === "secretary") return "Secretary";
  if (thread === "study") return "Study";
  const [, project, agent] = thread.split(":");
  return agent ? `${project} · ${agent}` : `${project}`;
}

export type NewMessage = {
  text: string; role?: string; author?: string; via?: unknown; kind?: unknown; meta?: unknown; engine?: unknown; wake?: unknown;
};

/** Stores a message and wakes the agent when it should. Also used in-process by the leads. */
export function addMessage(thread: string, m: NewMessage): Message | { error: string } {
  const c = getCtx();
  if (!validThread(thread)) return { error: "bad_thread" };
  if (typeof m.text !== "string") return { error: "text_required" };
  const text = cleanText(m.text, MAX_TEXT, true);
  if (!text) return { error: "text_required" };
  const role = m.role ?? "owner";
  if (role !== "owner" && role !== "agent" && role !== "system") return { error: "bad_role" };
  const via = m.via ?? null;
  if (via !== null && via !== "typed" && via !== "voice") return { error: "bad_via" };
  const kind = m.kind ?? "text";
  if (typeof kind !== "string" || !(MESSAGE_KINDS as readonly string[]).includes(kind)) return { error: "bad_kind" };
  const engine = m.engine ?? null;
  if (engine !== null && engine !== "nuc" && engine !== "claude") return { error: "bad_engine" };
  let meta: string | null = null;
  if (m.meta !== undefined && m.meta !== null) {
    if (typeof m.meta !== "object") return { error: "bad_meta" };
    meta = JSON.stringify(m.meta);
    if (meta.length > 4000) return { error: "meta_too_large" };
  }
  const wake = m.wake === undefined ? role === "owner" && via !== "voice" : m.wake;
  if (typeof wake !== "boolean") return { error: "bad_wake" };
  const author = cleanText(m.author ?? (role === "owner" ? "The owner" : role === "system" ? "System" : threadTitle(thread)), 60) || "The owner";
  const r = c.db.query(`INSERT INTO messages (thread, role, author, text, via, engine, kind, meta, created_at)
    VALUES ($thread, $role, $author, $text, $via, $engine, $kind, $meta, $t) RETURNING *`)
    .get({ thread, role, author, text, via, engine, kind, meta, t: c.now() }) as Row;
  const msg = view(r);
  indexDoc("message", msg.id, `${msg.author} · ${threadTitle(thread)}`, msg.text, msg.created_at);
  publish("threads", thread);
  if (wake && role === "owner" && wakeHook) {
    try { Promise.resolve(wakeHook(thread, msg)).catch(e => c.log(`wake hook (${thread}): ${(e as Error).message}`)); }
    catch (e) { c.log(`wake hook (${thread}): ${(e as Error).message}`); }
  }
  return msg;
}

export function markRead(thread: string): void {
  const c = getCtx();
  const last = (c.db.query("SELECT max(id) AS id FROM messages WHERE thread = $t").get({ t: thread }) as { id: number | null }).id ?? 0;
  // Already read up to here: say nothing. An open chat reloads on every "threads" event and marks the thread read,
  // so publishing again would make it reload (and rebuild its buttons) in an endless loop.
  const seen = c.db.query("SELECT last_id FROM thread_reads WHERE thread = $t").get({ t: thread }) as { last_id: number } | null;
  if (seen && seen.last_id === last) return;
  c.db.query("INSERT INTO thread_reads (thread, last_id, read_at) VALUES ($t, $id, $now) ON CONFLICT(thread) DO UPDATE SET last_id = excluded.last_id, read_at = excluded.read_at")
    .run({ t: thread, id: last, now: c.now() });
  publish("threads", thread);
}

export function listThreads() {
  const c = getCtx();
  const rows = c.db.query(`SELECT m.thread AS thread, count(*) AS n, max(m.id) AS last_id,
      sum(CASE WHEN m.role != 'owner' AND m.id > coalesce(r.last_id, 0) THEN 1 ELSE 0 END) AS unread
    FROM messages m LEFT JOIN thread_reads r ON r.thread = m.thread GROUP BY m.thread`).all() as { thread: string; n: number; last_id: number; unread: number }[];
  const byThread = new Map(rows.map(r => [r.thread, r]));
  for (const t of ["secretary", "study"]) if (!byThread.has(t)) byThread.set(t, { thread: t, n: 0, last_id: 0, unread: 0 });
  const out = [...byThread.values()].map(r => {
    const last = r.last_id ? view(c.db.query("SELECT * FROM messages WHERE id = $id").get({ id: r.last_id }) as Row) : null;
    if (last) last.text = last.text.slice(0, 200);
    return { thread: r.thread, title: threadTitle(r.thread), last, preview: last?.text ?? "", last_at: last?.created_at ?? null, unread: r.unread };
  });
  out.sort((a, b) => (b.last_at ?? 0) - (a.last_at ?? 0) || a.thread.localeCompare(b.thread));
  return out;
}

export function listMessages(thread: string, before: number | null, limit: number): Message[] {
  const c = getCtx();
  const rows = c.db.query(`SELECT * FROM messages WHERE thread = $thread ${before ? "AND id < $before" : ""} ORDER BY id DESC LIMIT $limit`)
    .all(before ? { thread, before, limit } : { thread, limit }) as Row[];
  return rows.reverse().map(view); // oldest first, like a chat
}

export function threadRoutes(router: Router): void {
  router.add("GET", "/api/threads", () => json({ threads: listThreads() }));
  router.add("GET", "/api/threads/:thread/messages", (_req, { params, url }) => {
    if (!validThread(params.thread!)) return fail(400, "bad_thread");
    const b = url.searchParams.get("before");
    const before = b === null ? null : Number(b);
    if (before !== null && (!Number.isInteger(before) || before < 1)) return fail(400, "bad_before");
    const limit = url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) return fail(400, "bad_limit");
    const messages = listMessages(params.thread!, before, limit);
    return json({ thread: params.thread, messages, hasMore: messages.length === limit });
  });
  router.add("POST", "/api/threads/:thread/messages", (_req, { params, body }) => {
    const r = addMessage(params.thread!, body as NewMessage);
    return "error" in r ? fail(400, r.error) : json(r, 201);
  });
  // A tap on one of a question's option buttons (Secretary, Study): mark it answered and send the choice as the owner's reply.
  // wake=false when the button already did its own job (e.g. saving a skill draft).
  router.add("POST", "/api/threads/:thread/messages/:id/answer", (_req, { params, body }) => {
    const c = getCtx();
    if (!validThread(params.thread!)) return fail(400, "bad_thread");
    const b = (body ?? {}) as { text?: unknown; wake?: unknown };
    const text = typeof b.text === "string" ? cleanText(b.text, 2000) : "";
    if (!text) return fail(400, "text_required");
    const row = c.db.query("SELECT * FROM messages WHERE id = $id AND thread = $t AND kind = 'question'").get({ id: Number(params.id), t: params.thread! }) as Row | null;
    if (!row) return fail(404, "not_found");
    const meta = view(row).meta as Record<string, unknown> | null ?? {};
    if (meta.answered) return fail(409, "already_answered");
    c.db.query("UPDATE messages SET meta = $m WHERE id = $id").run({ id: row.id, m: JSON.stringify({ ...meta, answered: 1, answer: text }) });
    const r = addMessage(params.thread!, { text, via: "typed", meta: { reply_to: row.id }, wake: b.wake !== false });
    return "error" in r ? fail(400, r.error) : json({ ok: true, message: r }, 201);
  });
  router.add("POST", "/api/threads/:thread/read", (_req, { params }) => {
    if (!validThread(params.thread!)) return fail(400, "bad_thread");
    markRead(params.thread!);
    return json({ ok: true });
  });
}
