// Search everything said: one FTS5 index (core_fts) over messages, briefs, board items and tasks,
// plus the mail module's mail_fts. One ranked list with kind, title, snippet and a link hash.

import type { Router } from "../mail/http";
import { fail, json } from "../mail/http";
import { cleanText, getCtx, tryCtx } from "../core/ctx";

export const SEARCH_KINDS = ["message", "brief", "board", "task", "mail"] as const;
export type SearchKind = (typeof SEARCH_KINDS)[number];
export const MARK_OPEN = "«", MARK_CLOSE = "»";

/** Adds or replaces one document. Never throws (search must not break a save). */
export function indexDoc(kind: SearchKind, ref: string | number, title: string, body: string, at: number): void {
  const c = tryCtx();
  if (!c) return;
  try {
    c.db.transaction(() => {
      const row = c.db.query(`INSERT INTO search_docs (kind, ref, at) VALUES ($kind, $ref, $at)
        ON CONFLICT(kind, ref) DO UPDATE SET at = excluded.at RETURNING id`).get({ kind, ref: String(ref), at }) as { id: number };
      c.db.query("DELETE FROM core_fts WHERE rowid = $id").run({ id: row.id });
      c.db.query("INSERT INTO core_fts (rowid, title, body) VALUES ($id, $title, $body)").run({ id: row.id, title: title.slice(0, 500), body: body.slice(0, 20_000) });
    })();
  } catch (e) { c.log(`search index: ${(e as Error).message}`); }
}

export function unindexDoc(kind: SearchKind, ref: string | number): void {
  const c = tryCtx();
  if (!c) return;
  try {
    const row = c.db.query("DELETE FROM search_docs WHERE kind = $kind AND ref = $ref RETURNING id").get({ kind, ref: String(ref) }) as { id: number } | null;
    if (row) c.db.query("DELETE FROM core_fts WHERE rowid = $id").run({ id: row.id });
  } catch (e) { c.log(`search unindex: ${(e as Error).message}`); }
}

export type Hit = { kind: SearchKind; id: string; title: string; snippet: string; link: string; at: number; score: number };

/** Where a result opens in the app. */
export function linkFor(kind: SearchKind, ref: string, extra?: string): string {
  switch (kind) {
    case "message": return threadLink(extra ?? "secretary");
    case "brief": return `#/secretary/briefs/${ref}`;
    case "board": return `#/${extra || "secretary"}/board/${ref}`;
    case "task": return `#/secretary/today?task=${ref}`;
    case "mail": return `#/secretary/mail/${ref}`;
  }
}
/** Where a thread opens: the sector's conversation, or the Builder project / agent page. */
export function threadLink(thread: string): string {
  if (thread === "study") return "#/study/thread";
  if (thread.startsWith("builder:")) return "#/builder/" + thread.slice(8).split(":").map(encodeURIComponent).join("/");
  return "#/secretary/thread";
}

function matchQuery(q: string): string | null {
  const words = q.match(/[\p{L}\p{N}]+/gu)?.slice(0, 8) ?? [];
  if (!words.length) return null;
  return words.map(w => `"${w.slice(0, 40)}"*`).join(" AND ");
}

export function search(q: string, kinds: SearchKind[], limit = 30): Hit[] {
  const c = getCtx();
  const m = matchQuery(q);
  if (!m) return [];
  const hits: Hit[] = [];
  const own = kinds.filter(k => k !== "mail");
  if (own.length) {
    const rows = c.db.query(`SELECT d.kind, d.ref, d.at, bm25(core_fts, 4.0, 1.0) AS score,
        f.title AS title, snippet(core_fts, -1, '${MARK_OPEN}', '${MARK_CLOSE}', '…', 18) AS snip, substr(f.body, 1, 160) AS head
      FROM core_fts f JOIN search_docs d ON d.id = f.rowid
      WHERE core_fts MATCH $q AND d.kind IN (${own.map(k => `'${k}'`).join(",")})
      ORDER BY score LIMIT $limit`).all({ q: m, limit }) as { kind: SearchKind; ref: string; at: number; score: number; title: string; snip: string; head: string }[];
    for (const r of rows) {
      let extra: string | undefined;
      if (r.kind === "message") {
        // ref is "<id>"; the thread is in the title's meta row
        const t = c.db.query("SELECT thread FROM messages WHERE id = $id").get({ id: Number(r.ref) }) as { thread: string } | null;
        extra = t?.thread;
        if (!t) continue;
      } else if (r.kind === "board") {
        const b = c.db.query("SELECT to_sector, project FROM board_items WHERE id = $id").get({ id: Number(r.ref) }) as { to_sector: string; project: string | null } | null;
        extra = b?.to_sector;
      }
      hits.push({ kind: r.kind, id: r.ref, title: r.title, snippet: r.snip || r.head || r.title, link: linkFor(r.kind, r.ref, extra), at: r.at, score: r.score });
    }
  }
  if (kinds.includes("mail")) {
    try {
      const rows = c.db.query(`SELECT i.id, i.subject, i.received_at AS at, bm25(mail_fts, 4.0, 1.0, 1.0, 1.0) AS score,
          snippet(mail_fts, -1, '${MARK_OPEN}', '${MARK_CLOSE}', '…', 18) AS snip
        FROM mail_fts JOIN mail_items i ON i.id = mail_fts.rowid WHERE mail_fts MATCH $q ORDER BY score LIMIT $limit`)
        .all({ q: m, limit }) as { id: number; subject: string; at: number; score: number; snip: string }[];
      for (const r of rows) hits.push({ kind: "mail", id: String(r.id), title: r.subject || "(no subject)", snippet: r.snip, link: linkFor("mail", String(r.id)), at: r.at, score: r.score });
    } catch { /* the mail tables are not there (tests) */ }
  }
  hits.sort((a, b) => a.score - b.score || b.at - a.at);
  return hits.slice(0, limit);
}

export function searchRoutes(router: Router): void {
  router.add("GET", "/api/search", (_req, { url }) => {
    const q = cleanText(url.searchParams.get("q") ?? "", 200);
    const raw = url.searchParams.get("kinds");
    let kinds: SearchKind[] = [...SEARCH_KINDS];
    if (raw) {
      kinds = [];
      for (const k0 of raw.split(",").slice(0, 10)) {
        const k = k0.trim().replace(/s$/, "") as SearchKind;
        if (!SEARCH_KINDS.includes(k)) return fail(400, "bad_kind");
        if (!kinds.includes(k)) kinds.push(k);
      }
    }
    const limit = url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : 30;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return fail(400, "bad_limit");
    return json({ q, marks: [MARK_OPEN, MARK_CLOSE], results: q ? search(q, kinds, limit) : [], searchedOn: "box" });
  });
}
