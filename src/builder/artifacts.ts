// Artifacts: what an agent (or a subagent it started) makes for the owner to look at, shown as a card in
// its thread and opened beside the chat. An agent shares a file from its project folder with the
// share_artifact tool; the hub copies it, so each version stays as it was when shared. Sharing the
// same file again adds a version instead of a new card.
//
//   <dataDir>/artifacts/<project>/<artifact id>/v<n>/<file>
//
// Served from /api/builder/projects/<p>/artifacts/<id>/v/<n>/<file>, walled off: pages and SVGs run
// in a sandbox with no origin and no network (the app frames them in <iframe sandbox="allow-scripts">);
// text kinds are plain text the app renders itself.

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, sep } from "node:path";

export const KINDS = ["html", "svg", "markdown", "mermaid", "react", "code", "image", "pdf"] as const;
export type Kind = (typeof KINDS)[number];
export const isKind = (v: unknown): v is Kind => (KINDS as readonly unknown[]).includes(v);
export const MAX_BYTES = 10 * 1024 * 1024;
export const MAX_VERSIONS = 50;

const EXT: Record<string, Kind> = {
  ".html": "html", ".htm": "html", ".svg": "svg", ".md": "markdown", ".markdown": "markdown",
  ".mmd": "mermaid", ".mermaid": "mermaid", ".jsx": "react", ".tsx": "react",
  ".png": "image", ".jpg": "image", ".jpeg": "image", ".gif": "image", ".webp": "image", ".avif": "image",
  ".pdf": "pdf",
};
const CODE = new Set([".js", ".mjs", ".cjs", ".ts", ".py", ".sh", ".bash", ".css", ".json", ".txt", ".csv", ".tsv", ".yaml", ".yml", ".toml",
  ".sql", ".c", ".h", ".cpp", ".hpp", ".rs", ".go", ".java", ".kt", ".swift", ".rb", ".lua", ".scad", ".gcode", ".ini", ".xml", ".diff", ".patch", ".log"]);

export function kindOf(file: string): Kind | null {
  const e = extname(file).toLowerCase();
  return EXT[e] ?? (CODE.has(e) ? "code" : null);
}

const IMAGE_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".avif": "image/avif" };

/** The response headers for one version, by kind. Pages and SVGs get a sandbox with no origin and no network. */
/** Who may frame a page or drawing: the hub itself, named by host. Not 'self': the CSP sandbox gives the
    page an opaque origin, and what 'self' means then isn't something to lean on across browsers.
    (checkHost has already limited Host to the tailnet name or localhost; anything odd still gets 'none'.) */
export function hubAncestors(req: Request): string {
  const host = req.headers.get("host") || new URL(req.url).host;
  return /^[a-z0-9.-]+(:\d{1,5})?$/i.test(host) ? `https://${host} http://${host}` : "'none'";
}

export function artifactHeaders(kind: Kind, file: string, download: boolean, ancestors = "'none'"): Record<string, string> {
  const base: Record<string, string> = {
    "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cross-Origin-Resource-Policy": "same-origin",
    "Cache-Control": "private, max-age=31536000, immutable",
    "Content-Disposition": `${download ? "attachment" : "inline"}; filename="${file.replace(/["\\\r\n]/g, "_")}"`,
  };
  if (download) return { ...base, "Content-Type": "application/octet-stream", "Content-Security-Policy": "default-src 'none'; sandbox" };
  if (kind === "html" || kind === "svg") return {
    ...base, "Content-Type": kind === "html" ? "text/html; charset=utf-8" : "image/svg+xml",
    "Content-Security-Policy": "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob: data:; style-src 'unsafe-inline' data:; " +
      `img-src data: blob:; font-src data:; media-src data: blob:; worker-src blob:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors ${ancestors}`,
  };
  if (kind === "image") return { ...base, "Content-Type": IMAGE_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream", "Content-Security-Policy": "default-src 'none'; sandbox" };
  // Browser PDF viewers don't run in a sandboxed frame, so a PDF gets no sandbox, only no framing by other sites.
  if (kind === "pdf") return { ...base, "Content-Type": "application/pdf", "X-Frame-Options": "SAMEORIGIN", "Content-Security-Policy": "default-src 'none'; frame-ancestors 'self'" };
  return { ...base, "Content-Type": "text/plain; charset=utf-8", "Content-Security-Policy": "default-src 'none'; sandbox" };
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS builder_artifacts (
  id INTEGER PRIMARY KEY, project TEXT NOT NULL, src TEXT NOT NULL, path TEXT NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL,
  agent TEXT NOT NULL, made_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  UNIQUE (project, src)
);
CREATE TABLE IF NOT EXISTS builder_artifact_versions (
  artifact INTEGER NOT NULL, n INTEGER NOT NULL, file TEXT NOT NULL, size INTEGER NOT NULL, sha TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '', agent TEXT NOT NULL, made_by TEXT, created_at INTEGER NOT NULL,
  PRIMARY KEY (artifact, n)
);
`;

export type Artifact = { id: number; project: string; src: string; path: string; title: string; kind: Kind; agent: string; made_by: string | null; created_at: number; updated_at: number };
export type Version = { artifact: number; n: number; file: string; size: number; sha: string; note: string; agent: string; made_by: string | null; created_at: number };

/** A file name worth keeping and safe in a path and a header. */
export function safeName(name: string): string {
  const s = basename(name).replace(/[^A-Za-z0-9._ ()+-]/g, "_").replace(/^[.\s]+/, "").slice(0, 100);
  return s || "artifact";
}

export class Artifacts {
  constructor(private db: Database, private root: string, private now: () => number) { db.exec(SCHEMA); }

  get(project: string, id: number): Artifact | null {
    return (this.db.query("SELECT * FROM builder_artifacts WHERE project=$project AND id=$id").get({ project, id }) as Artifact) ?? null;
  }
  list(project: string): (Artifact & { versions: Version[] })[] {
    const rows = this.db.query("SELECT * FROM builder_artifacts WHERE project=$project ORDER BY updated_at DESC, id DESC").all({ project }) as Artifact[];
    return rows.map(a => ({ ...a, versions: this.versions(a.id) }));
  }
  versions(id: number): Version[] { return this.db.query("SELECT * FROM builder_artifact_versions WHERE artifact=$id ORDER BY n").all({ id }) as Version[]; }
  version(id: number, n: number): Version | null { return (this.db.query("SELECT * FROM builder_artifact_versions WHERE artifact=$id AND n=$n").get({ id, n }) as Version) ?? null; }
  fileOf(a: Artifact, v: Version): string { return join(this.root, a.project, String(a.id), `v${v.n}`, v.file); }

  /** Checks and copies one file. `roots` are the folders the agent may share from (its project's). */
  share(o: { project: string; roots: string[]; cwd: string; path: string; title: string; kind?: unknown; note?: string; agent: string; made_by?: string | null }):
    { ok: true; artifact: Artifact; version: Version; isNew: boolean; unchanged: boolean } | { ok: false; error: string } {
    const want = o.path.trim();
    if (!want) return { ok: false, error: "Give the file's path in your project folder." };
    let real: string;
    try { real = realpathSync(isAbsolute(want) ? want : join(o.cwd, want)); } catch { return { ok: false, error: `No file at ${want}.` }; }
    let rel: string | null = null;
    for (const r of o.roots) {
      let root: string;
      try { root = realpathSync(r); } catch { continue; }
      if (real.startsWith(root + sep)) { rel = relative(root, real); break; }
    }
    if (rel === null) return { ok: false, error: "Only files inside this project's folder can be shared." };
    if (rel.split(sep).some(p => p.startsWith("."))) return { ok: false, error: "Hidden files and folders (names starting with a dot) can't be shared." };
    let st: ReturnType<typeof statSync>;
    try { st = statSync(real); } catch { return { ok: false, error: `No file at ${want}.` }; }
    if (!st.isFile()) return { ok: false, error: "That's a folder; share one file." };
    if (st.size > MAX_BYTES) return { ok: false, error: `That file is over ${MAX_BYTES / 1024 / 1024} MB.` };
    const kind = isKind(o.kind) ? o.kind : kindOf(real);
    if (!kind) return { ok: false, error: "That kind of file can't be shown. Share a page (.html), an SVG, Markdown, Mermaid (.mmd), React (.jsx), code, an image or a PDF." };
    const bytes = readFileSync(real);
    const sha = createHash("sha256").update(bytes).digest("hex");
    const at = this.now();
    let a = (this.db.query("SELECT * FROM builder_artifacts WHERE project=$project AND src=$src").get({ project: o.project, src: real }) as Artifact) ?? null;
    const isNew = !a;
    if (a) {
      const vs = this.versions(a.id);
      const last = vs[vs.length - 1]!;
      if (last.sha === sha) {
        if (o.title && o.title !== a.title) this.db.query("UPDATE builder_artifacts SET title=$title WHERE id=$id").run({ id: a.id, title: o.title });
        return { ok: true, artifact: this.get(o.project, a.id)!, version: last, isNew: false, unchanged: true };
      }
      if (vs.length >= MAX_VERSIONS) return { ok: false, error: `This artifact already has ${MAX_VERSIONS} versions. Share it under a new file name.` };
      this.db.query("UPDATE builder_artifacts SET title=$title, kind=$kind, updated_at=$at WHERE id=$id").run({ id: a.id, title: o.title || a.title, kind, at });
    } else {
      const id = Number(this.db.query(`INSERT INTO builder_artifacts (project, src, path, title, kind, agent, made_by, created_at, updated_at)
        VALUES ($project, $src, $path, $title, $kind, $agent, $made_by, $at, $at)`)
        .run({ project: o.project, src: real, path: rel, title: o.title || basename(real), kind, agent: o.agent, made_by: o.made_by ?? null, at }).lastInsertRowid);
      a = this.get(o.project, id)!;
    }
    const n = (this.db.query("SELECT coalesce(max(n),0) n FROM builder_artifact_versions WHERE artifact=$id").get({ id: a.id }) as { n: number }).n + 1;
    const file = safeName(real);
    const dir = join(this.root, o.project, String(a.id), `v${n}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, file), bytes, { mode: 0o600 });
    this.db.query(`INSERT INTO builder_artifact_versions (artifact, n, file, size, sha, note, agent, made_by, created_at)
      VALUES ($id, $n, $file, $size, $sha, $note, $agent, $made_by, $at)`)
      .run({ id: a.id, n, file, size: bytes.length, sha, note: o.note ?? "", agent: o.agent, made_by: o.made_by ?? null, at });
    return { ok: true, artifact: this.get(o.project, a.id)!, version: this.version(a.id, n)!, isNew, unchanged: false };
  }
}
