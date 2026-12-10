// Drop: Taildrop-style file sending between the owner's devices and the box, inside the app.
//
//   POST   /api/drop/upload?dest=inbox|secretary|study|project:<id>[&thread=builder:<id>:<agent>]   raw file body, streamed to disk
//            (thread: which of the project's threads the file message goes to; default its coordinator's)
//            headers: X-Drop: 1, X-Drop-Name: <percent-encoded file name>; Content-Type = the file's type
//            optional X-Drop-Note: <percent-encoded note, shown on the file and as the thread message>
//            optional ?wake=1 wakes the agent on the thread message (default: it only posts the file)
//   GET    /api/drop?dest=&direction=&limit=      { files, new }  (new = unseen files from the box)
//   GET    /api/drop/:id                          one file
//   GET    /api/drop/:id/file[?download=1]        the bytes, byte ranges, inline for images/PDF/audio
//   POST   /api/drop/:id/seen                     clears the "new" badge
//   DELETE /api/drop/:id  (or POST .../remove)    moves it to <Drop>/.trash/ (never deletes)
//   POST   /api/drop/:id/restore                  moves it back
//   GET    /api/drop/devices                      { devices: [{id, name, client, last_seen, push}] }  (seen in the last 60 days)
//   POST   /api/drop/devices {id, name?, client?, tz?} this install says hello (and what the owner calls it)
//          dest=device:<id> on upload sends the file to one device: it lands in that device's inbox (with a push
//          to that device only, tap opens #/drop/<file id>); other devices list it under Sent. X-Drop-From: the sender's id.
//          GET /api/drop?device=<my id> marks which files are addressed to me (incoming, new).
//   POST   /api/drop/from-box {path, note?, cwd?, dest?, author?}   an agent hands the owner a file (drop_file tool)
//
// Layout under the Drop folder (HUB_DROP_DIR, default ~/.local/share/argos/Drop): sent/ (to the inbox), secretary/, study/, projects/<id>/ (or the
// project's own folder's drop/ once the Builder says where that is), from-box/, .trash/.
// Rows live in the drop_files table. Every change publishes a "drop" event.

import { reportDeviceZone } from "../hubtz";
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { closeSync, constants, copyFileSync, existsSync, linkSync, mkdirSync, openSync, realpathSync, renameSync, statSync, statfsSync, unlinkSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { checkHost, checkRead, fail, hostsFromEnv, json, SECURITY_HEADERS } from "../mail/http";
import { userFolders } from "../config";
import { DROP_MAX_FILE, guardBodies, NON_UPLOAD_MAX, UPLOAD_PATH } from "./limit";
import { fileType, isInline, numbered, sanitizeName } from "./names";

export { DROP_MAX_FILE, DROP_MAX_REQUEST, guardBodies, NON_UPLOAD_MAX } from "./limit";
export { sanitizeName } from "./names";

export type Direction = "sent" | "from_box";
export type DropRow = {
  id: number; name: string; size: number; type: string; dest: string; direction: Direction; path: string;
  created_at: number; seen_at: number | null; note: string | null; author: string | null; removed_at: number | null;
};

export type DropOptions = {
  root?: string;
  /** Host names the hub answers to (HUB_ORIGIN's by default); loopback always works. */
  hosts?: string[];
  maxBytes?: number;
  /** Free space that must remain after a file is stored. */
  minFree?: number;
  freeBytes?: (dir: string) => number;
  /** The Builder's folder for a project, when it has one (files go to <folder>/drop/). */
  projectDir?: (id: string) => string | null;
  /** Folders agents may hand files from (drop_file), besides ~/Drop. */
  agentRoots?: string[];
  publish?: (kind: string, id?: number | null) => void;
  /** Pushes to one device's subscriptions only; resolves to how many accepted it. */
  notifyDevice?: (deviceId: string, n: { title: string; body: string; url: string; tag: string }) => Promise<number>;
  log?: (m: string) => void;
  now?: () => number;
  maxUploads?: number;
};

type HubApp = { handle: (req: Request) => Response | Promise<Response> };

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS drop_files (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    size INTEGER NOT NULL,
    type TEXT NOT NULL,
    dest TEXT NOT NULL,                 -- inbox | secretary | project:<id>
    direction TEXT NOT NULL,            -- sent (the owner -> box) | from_box (box -> the owner)
    path TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    seen_at INTEGER,
    note TEXT,
    author TEXT,
    removed_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS drop_devices (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    client TEXT,
    last_seen INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS drop_files_dir ON drop_files (direction, removed_at, created_at);
`;

const GiB = 1024 * 1024 * 1024;
const DEVICE_RE = /^[a-f0-9]{16,40}$/;
const DEVICE_SEEN_MS = 60 * 86_400_000;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function parseDest(v: string | null | undefined): string | null {
  if (v === "inbox" || v === "secretary" || v === "study") return v;
  if (v && v.startsWith("device:") && DEVICE_RE.test(v.slice(7))) return v;
  if (v && v.startsWith("project:") && ID_RE.test(v.slice(8))) return v;
  return null;
}

/** The thread a sent file is posted to. For a project, `want` may pick one of its threads (a helper's). */
export function threadFor(dest: string, want?: string | null): string | null {
  if (dest === "secretary" || dest === "study") return dest;
  if (!dest.startsWith("project:")) return null;
  const base = `builder:${dest.slice(8)}`;
  return want && (want === base || (want.startsWith(base + ":") && /^[a-z0-9][a-z0-9-]{0,40}$/.test(want.slice(base.length + 1)))) ? want : base;
}

function asciiName(name: string): string {
  return name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\%]/g, "_");
}
export function disposition(kind: "inline" | "attachment", name: string): string {
  return `${kind}; filename="${asciiName(name)}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase())}`;
}

/** One Range header against a size: [start, end] inclusive, "none" for no/unsupported range, null if unsatisfiable. */
export function parseRange(header: string | null, size: number): [number, number] | "none" | null {
  if (!header) return "none";
  const m = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!m || (m[1] === "" && m[2] === "")) return "none"; // multi-range or junk: send it all
  let start: number, end: number;
  if (m[1] === "") { const n = Number(m[2]); if (n === 0) return null; start = Math.max(0, size - n); end = size - 1; }
  else { start = Number(m[1]); end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1); }
  if (start >= size || start > end) return null;
  return [start, end];
}

export function registerDrop(app: HubApp, db: Database, opts: DropOptions = {}) {
  db.exec(SCHEMA);
  const log = opts.log ?? console.log;
  const now = opts.now ?? Date.now;
  const folders = userFolders();
  const root = resolve(opts.root ?? folders.drop);
  const home = process.env.HOME || homedir();
  const maxBytes = opts.maxBytes ?? DROP_MAX_FILE;
  const minFree = opts.minFree ?? 1 * GiB;
  const hosts = opts.hosts ?? hostsFromEnv();
  const maxUploads = opts.maxUploads ?? 4;
  const freeBytes = opts.freeBytes ?? ((dir: string) => { const s = statfsSync(dir); return Number(s.bavail) * Number(s.bsize); });
  const agentRoots = [folders.sectors, folders.notebook, folders.projects, root, ...(opts.agentRoots ?? []),
    ...(process.env.HUB_DROP_AGENT_ROOTS ? process.env.HUB_DROP_AGENT_ROOTS.split(":").filter(Boolean) : [])].map(r => resolve(r));
  let uploading = 0;

  // The Builder's projects (builder_projects, once the Builder is merged): a project's files go in its own
  // folder's drop/, and agents may hand over files from the project's folders. Without the table: <Drop>/projects/<id>/.
  type ProjectRow = { dir: string; workdir: string; kind: string };
  const projectFolder = (id: string): string | null => {
    if (opts.projectDir) return opts.projectDir(id);
    try {
      const r = db.query("SELECT dir, kind FROM builder_projects WHERE id = $id").get({ id }) as ProjectRow | null;
      // This app's own project folder is the hub's own repo: never write uploads into that.
      return r && r.kind !== "self-app" && isAbsolute(r.dir) ? r.dir : null;
    } catch { return null; }
  };
  const projectRoots = (): string[] => {
    try { return (db.query("SELECT dir, workdir FROM builder_projects").all() as ProjectRow[]).flatMap(r => [r.dir, r.workdir]).filter(d => d && isAbsolute(d)); }
    catch { return []; }
  };

  mkdirSync(root, { recursive: true, mode: 0o755 });

  let pub: ((kind: string, id?: number | null) => void) | null | undefined = opts.publish;
  const publish = async (id: number | null) => {
    if (pub === undefined) {
      try { const spec = "../events"; pub = ((await import(spec)) as { publish: (k: string, id?: number | null) => void }).publish; } catch { pub = null; }
    }
    try { pub?.("drop", id); } catch (e) { log(`drop: publish failed: ${(e as Error).message}`); }
  };

  // ---- storage ----
  function destDir(dest: string, direction: Direction): string {
    if (direction === "from_box") return join(root, "from-box");
    if (dest === "secretary") return join(root, "secretary");
    if (dest === "study") return join(root, "study");
    if (dest.startsWith("device:")) return join(root, "devices");
    if (dest.startsWith("project:")) {
      const id = dest.slice(8);
      let folder: string | null = null;
      try { folder = projectFolder(id); } catch { folder = null; }
      return folder ? join(folder, "drop") : join(root, "projects", id);
    }
    return join(root, "sent");
  }

  /** Hard-links tmp to dir/name, or dir/name (2) ... when taken; never overwrites. Removes tmp. */
  function place(tmp: string, dir: string, wanted: string): { name: string; path: string } {
    for (let n = 1; n < 10_000; n++) {
      const name = n === 1 ? wanted : numbered(wanted, n);
      const path = join(dir, name);
      try { linkSync(tmp, path); unlinkSync(tmp); return { name, path }; }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") { try { unlinkSync(tmp); } catch { /* gone */ } throw e; } }
    }
    try { unlinkSync(tmp); } catch { /* gone */ }
    throw new Error("no free name");
  }

  const insert = db.query(
    `INSERT INTO drop_files (name, size, type, dest, direction, path, created_at, seen_at, note, author)
     VALUES ($name, $size, $type, $dest, $direction, $path, $now, $seen, $note, $author) RETURNING *`);
  const byId = (id: number) => db.query("SELECT * FROM drop_files WHERE id = $id").get({ id }) as DropRow | null;

  // `viewer` is the asking device's id: a file sent to that device is incoming (and new) for it, Sent for the others.
  const present = (r: DropRow, viewer: string | null = null) => {
    const mine = r.dest === `device:${viewer}`;
    return {
    id: r.id, name: r.name, size: r.size, type: r.type, dest: r.dest, direction: r.direction,
    created_at: r.created_at, seen_at: r.seen_at, note: r.note, author: r.author,
    incoming: r.direction === "from_box" || mine,
    new: r.seen_at === null && (r.direction === "from_box" || mine),
    inline: isInline(r.type),
    url: `/api/drop/${r.id}/file`,
    };
  };

  // ---- devices ----
  const cleanName = (v: unknown, max: number) => String(v ?? "").replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, max);
  const deviceName = (id: string) => (db.query("SELECT name FROM drop_devices WHERE id = $id").get({ id }) as { name: string } | null)?.name ?? null;
  function listDevices(): Response {
    const rows = db.query("SELECT * FROM drop_devices WHERE last_seen > $since ORDER BY last_seen DESC").all({ since: now() - DEVICE_SEEN_MS }) as { id: string; name: string; client: string | null; last_seen: number }[];
    let pushIds = new Set<string>();
    try { pushIds = new Set((db.query("SELECT DISTINCT device_id FROM push_subscriptions WHERE device_id IS NOT NULL").all() as { device_id: string }[]).map(r => r.device_id)); } catch { /* no push table */ }
    return json({ devices: rows.map(r => ({ ...r, push: pushIds.has(r.id) })) });
  }
  async function hello(req: Request): Promise<Response> {
    const bad = checkJson(req);
    if (bad) return bad;
    const body = await readJson(req);
    if (!body) return fail(400, "bad_json");
    if (typeof body.id !== "string" || !DEVICE_RE.test(body.id)) return fail(400, "bad_device");
    const client = cleanName(body.client, 40) || null;
    const name = cleanName(body.name, 40) || client || "Device";
    const before = db.query("SELECT name, client FROM drop_devices WHERE id = $id").get({ id: body.id }) as { name: string; client: string | null } | null;
    db.query(`INSERT INTO drop_devices (id, name, client, last_seen) VALUES ($id, $name, $client, $now)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, client = excluded.client, last_seen = excluded.last_seen`).run({ id: body.id, name, client, now: now() });
    // Only a new device or a new name is news: publishing every hello would make each page that
    // listens for 'drop' say hello again, forever.
    if (!before || before.name !== name || before.client !== client) await publish(null);
    // The zone this install is in; the hub follows the device the owner used last (Settings › Time).
    try { reportDeviceZone({ id: body.id, client, name, tz: body.tz }); } catch (e) { log(`drop: time zone report failed: ${(e as Error).message}`); }
    return json({ device: { id: body.id, name, client } });
  }

  async function announce(r: DropRow, wake: boolean, want?: string | null) {
    await publish(r.id);
    if (r.dest.startsWith("device:") && opts.notifyDevice) {
      try { await opts.notifyDevice(r.dest.slice(7), { title: r.author ? `${r.author} sent you a file` : "A file for you", body: r.note ? `${r.name} · ${r.note}` : r.name, url: `/#/drop/${r.id}`, tag: `drop:${r.id}` }); }
      catch (e) { log(`drop: device push failed: ${(e as Error).message}`); }
    }
    const thread = r.direction === "sent" ? threadFor(r.dest, want) : null;
    if (!thread) return;
    try {
      const res = await app.handle(new Request("http://127.0.0.1/api/threads/" + encodeURIComponent(thread) + "/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" },
        body: JSON.stringify({ text: r.note || r.name, via: null, kind: "file", wake, meta: { drop_id: r.id, name: r.name, size: r.size, type: r.type, dest: r.dest, url: `/api/drop/${r.id}/file`, path: r.path } }),
      }));
      if (!res.ok && res.status !== 404) log(`drop: thread post ${thread} -> ${res.status}`);
    } catch (e) { log(`drop: thread post failed: ${(e as Error).message}`); }
  }

  // ---- checks ----
  function checkUpload(req: Request): Response | null {
    const bad = checkHost(req, hosts) ?? checkRead(req);
    if (bad) return bad;
    const origin = req.headers.get("origin");
    if (origin) {
      let o: string;
      try { o = new URL(origin).host; } catch { return fail(403, "bad_origin"); }
      const hs = [req.headers.get("host"), req.headers.get("x-forwarded-host")].filter(Boolean);
      if (!hs.includes(o)) return fail(403, "cross_origin");
    }
    if (req.headers.get("x-drop") !== "1") return fail(400, "x_drop_required");
    return null;
  }
  function checkJson(req: Request): Response | null {
    const bad = checkHost(req, hosts) ?? checkRead(req);
    if (bad) return bad;
    const origin = req.headers.get("origin");
    if (origin) {
      let o: string;
      try { o = new URL(origin).host; } catch { return fail(403, "bad_origin"); }
      const hs = [req.headers.get("host"), req.headers.get("x-forwarded-host")].filter(Boolean);
      if (!hs.includes(o)) return fail(403, "cross_origin");
    }
    if (!(req.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) return fail(415, "json_only");
    if (Number(req.headers.get("content-length") || 0) > 8 * 1024) return fail(413, "too_large");
    return null;
  }
  async function readJson(req: Request): Promise<Record<string, unknown> | null> {
    const text = await req.text();
    if (text.length > 8 * 1024) return null;
    try { const v = JSON.parse(text || "{}"); return v && typeof v === "object" && !Array.isArray(v) ? v : null; } catch { return null; }
  }

  // ---- upload ----
  async function upload(req: Request, url: URL): Promise<Response> {
    const bad = checkUpload(req);
    if (bad) return bad;
    const dest = parseDest(url.searchParams.get("dest") ?? "inbox");
    if (!dest) return fail(400, "bad_dest");
    let rawName = req.headers.get("x-drop-name") ?? "";
    try { rawName = decodeURIComponent(rawName); } catch { /* use it as sent */ }
    const name = sanitizeName(rawName);
    let note: string | null = null;
    try { note = decodeURIComponent(req.headers.get("x-drop-note") ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 300) || null; } catch { note = null; }
    const lenHeader = req.headers.get("content-length");
    const declared = lenHeader === null ? null : Number(lenHeader);
    if (declared !== null && (!Number.isFinite(declared) || declared < 0)) return fail(400, "bad_length");
    if (declared !== null && declared > maxBytes) return fail(413, "too_large");
    if (declared === 0 || !req.body) return fail(400, "empty");
    if (uploading >= maxUploads) return fail(429, "too_many_uploads");

    let author: string | null = null;
    const from = req.headers.get("x-drop-from") ?? "";
    if (DEVICE_RE.test(from)) author = deviceName(from);
    if (dest.startsWith("device:") && deviceName(dest.slice(7)) === null) return fail(404, "unknown_device");
    const dir = destDir(dest, "sent");
    try { mkdirSync(dir, { recursive: true, mode: 0o755 }); } catch { return fail(500, "cannot_create_folder"); }
    let free = freeBytes(dir);
    if (free - (declared ?? 0) < minFree) return fail(507, "disk_full");

    uploading++;
    const tmp = join(dir, `.part-${randomUUID()}`);
    let fd = -1, size = 0, sinceCheck = 0;
    const cleanup = () => { if (fd >= 0) { try { closeSync(fd); } catch { /* closed */ } fd = -1; } try { unlinkSync(tmp); } catch { /* none */ } };
    try {
      fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o640);
      const reader = req.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) { reader.cancel().catch(() => {}); cleanup(); return fail(413, "too_large"); }
        sinceCheck += value.byteLength;
        if (sinceCheck >= 256 * 1024 * 1024) {
          sinceCheck = 0; free = freeBytes(dir);
          if (free < minFree) { reader.cancel().catch(() => {}); cleanup(); return fail(507, "disk_full"); }
        }
        let off = 0;
        while (off < value.byteLength) off += writeSync(fd, value, off, value.byteLength - off);
      }
      closeSync(fd); fd = -1;
      if (size === 0) { cleanup(); return fail(400, "empty"); }
      if (declared !== null && size !== declared) { cleanup(); return fail(400, "incomplete"); }
      const placed = place(tmp, dir, name);
      const row = insert.get({
        name: placed.name, size, type: fileType(placed.name, req.headers.get("content-type")), dest, direction: "sent",
        path: placed.path, now: now(), seen: dest.startsWith("device:") ? null : now(), note, author,
      }) as DropRow;
      log(`drop: received ${row.name} (${size} bytes) -> ${dest}`);
      await announce(row, url.searchParams.get("wake") === "1", url.searchParams.get("thread"));
      return json({ file: present(row, DEVICE_RE.test(from) ? from : null) }, 201);
    } catch (e) {
      cleanup();
      log(`drop: upload failed: ${(e as Error).message}`);
      const code = (e as NodeJS.ErrnoException).code;
      return fail(code === "ENOSPC" ? 507 : 400, code === "ENOSPC" ? "disk_full" : "upload_failed");
    } finally { uploading--; }
  }

  // ---- agent-made files ----
  function agentPath(raw: string, cwdRaw: unknown): { path: string } | { error: string } {
    let cwd: string | null = null;
    if (typeof cwdRaw === "string" && isAbsolute(cwdRaw)) {
      try {
        const c = realpathSync(cwdRaw);
        const h = realpathOr(home);
        // A folder in $HOME (not a hidden one), or one of the agents' own folders (which may be under ~/.local/share).
        const inRoot = [...agentRoots, ...projectRoots().map(r => resolve(r))].map(realpathOr).some(a => c === a || c.startsWith(a + sep));
        if (c !== h && ((c.startsWith(h + sep) && !hasHidden(c.slice(h.length))) || inRoot)) cwd = c;
      } catch { /* not a folder */ }
    }
    const abs = isAbsolute(raw) ? raw : cwd ? resolve(cwd, raw) : null;
    if (!abs) return { error: "path_not_absolute" };
    let real: string;
    try { real = realpathSync(abs); } catch { return { error: "not_found" }; }
    const allowed = [...agentRoots, ...projectRoots().map(r => resolve(r))].map(realpathOr).concat(cwd ? [cwd] : []);
    const inside = allowed.find(a => real === a || real.startsWith(a + sep));
    if (!inside) return { error: "path_not_allowed" };
    if (hasHidden(real.slice(inside.length)) || /\.(pem|key|p12|pfx)$/i.test(real) || /(^|\/)(hub\.env|id_[a-z0-9]+)$/i.test(real)) return { error: "path_not_allowed" };
    return { path: real };
  }
  const realpathOr = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
  const hasHidden = (rel: string) => rel.split(sep).some(s => s.startsWith(".") && s.length > 0);

  async function fromBox(req: Request): Promise<Response> {
    const bad = checkJson(req);
    if (bad) return bad;
    const body = await readJson(req);
    if (!body) return fail(400, "bad_json");
    if (typeof body.path !== "string" || !body.path) return fail(400, "path_missing");
    const dest = body.dest === undefined ? "inbox" : parseDest(String(body.dest));
    if (!dest) return fail(400, "bad_dest");
    const p = agentPath(body.path, body.cwd);
    if ("error" in p) return fail(p.error === "not_found" ? 404 : 403, p.error);
    const st = statSync(p.path);
    if (!st.isFile()) return fail(400, "not_a_file");
    if (st.size === 0) return fail(400, "empty");
    if (st.size > maxBytes) return fail(413, "too_large");
    const dir = destDir(dest, "from_box");
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    if (freeBytes(dir) - st.size < minFree) return fail(507, "disk_full");
    const tmp = join(dir, `.part-${randomUUID()}`);
    try {
      copyFileSync(p.path, tmp);
      const placed = place(tmp, dir, sanitizeName(basename(p.path)));
      const note = typeof body.note === "string" && body.note.trim() ? body.note.trim().slice(0, 300) : null;
      const author = typeof body.author === "string" && body.author.trim() ? body.author.trim().slice(0, 60) : null;
      const row = insert.get({
        name: placed.name, size: st.size, type: fileType(placed.name), dest, direction: "from_box",
        path: placed.path, now: now(), seen: null, note, author,
      }) as DropRow;
      log(`drop: ${row.name} (${row.size} bytes) from the box`);
      await announce(row, false);
      return json({ file: present(row) }, 201);
    } catch (e) {
      try { unlinkSync(tmp); } catch { /* none */ }
      log(`drop: copy failed: ${(e as Error).message}`);
      return fail(500, "copy_failed");
    }
  }

  // ---- list, download, seen, trash ----
  function list(url: URL): Response {
    const me = url.searchParams.get("device");
    const viewer = me && DEVICE_RE.test(me) ? me : null;
    if (viewer) db.query("UPDATE drop_devices SET last_seen = $now WHERE id = $id").run({ now: now(), id: viewer });
    const where = ["removed_at IS NULL"]; const args: Record<string, string | number> = {};
    const dest = url.searchParams.get("dest");
    if (dest) { const d = parseDest(dest); if (!d) return fail(400, "bad_dest"); where.push("dest = $dest"); args.dest = d; }
    const dir = url.searchParams.get("direction");
    if (dir) { if (dir !== "sent" && dir !== "from_box") return fail(400, "bad_direction"); where.push("direction = $dir"); args.dir = dir; }
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit")) || 200));
    const rows = db.query(`SELECT * FROM drop_files WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ${limit}`).all(args) as DropRow[];
    const n = db.query("SELECT COUNT(*) AS n FROM drop_files WHERE removed_at IS NULL AND seen_at IS NULL AND (direction = 'from_box' OR dest = $me)").get({ me: viewer ? `device:${viewer}` : "" }) as { n: number };
    return json({ files: rows.map(r => present(r, viewer)), new: n.n });
  }

  function download(req: Request, url: URL, id: number): Response {
    const row = byId(id);
    if (!row || row.removed_at !== null) return fail(404, "not_found");
    const f = Bun.file(row.path);
    let size: number;
    try { size = statSync(row.path).size; } catch { return fail(404, "file_missing"); }
    const asInline = isInline(row.type) && url.searchParams.get("download") !== "1";
    const headers: Record<string, string> = {
      ...SECURITY_HEADERS,
      // The bytes are untrusted: never let them run, whatever the type says. (A sandboxed PDF won't show
      // in the preview frame, and a PDF can't script this origin, so PDFs skip the sandbox.)
      "Content-Security-Policy": "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'" + (row.type === "application/pdf" ? "" : "; sandbox"),
      "Content-Type": row.type, "Content-Disposition": disposition(asInline ? "inline" : "attachment", row.name),
      "Accept-Ranges": "bytes", "Cache-Control": "private, no-cache",
    };
    const range = parseRange(req.headers.get("range"), size);
    if (range === null) return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` } });
    if (range === "none") {
      headers["Content-Length"] = String(size);
      return new Response(req.method === "HEAD" ? null : f, { status: 200, headers });
    }
    const [start, end] = range;
    headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
    headers["Content-Length"] = String(end - start + 1);
    return new Response(req.method === "HEAD" ? null : f.slice(start, end + 1), { status: 206, headers });
  }

  async function mark(id: number): Promise<Response> {
    const row = byId(id);
    if (!row || row.removed_at !== null) return fail(404, "not_found");
    if (row.seen_at === null) { db.query("UPDATE drop_files SET seen_at = $now WHERE id = $id").run({ now: now(), id }); await publish(id); }
    return json({ file: present(byId(id)!) });
  }

  const trashDir = join(root, ".trash");
  async function remove(id: number): Promise<Response> {
    const row = byId(id);
    if (!row || row.removed_at !== null) return fail(404, "not_found");
    mkdirSync(trashDir, { recursive: true, mode: 0o700 });
    let target = join(trashDir, `${id}-${row.name}`);
    try {
      if (existsSync(row.path)) { try { renameSync(row.path, target); } catch { copyFileSync(row.path, target); unlinkSync(row.path); } }
      else target = row.path; // already gone from disk: just hide the row
    } catch (e) { log(`drop: trash failed: ${(e as Error).message}`); return fail(500, "trash_failed"); }
    db.query("UPDATE drop_files SET removed_at = $now, path = $path WHERE id = $id").run({ now: now(), path: target, id });
    await publish(id);
    return json({ ok: true, id });
  }

  async function restore(id: number): Promise<Response> {
    const row = byId(id);
    if (!row || row.removed_at === null) return fail(404, "not_found");
    const dir = destDir(row.dest, row.direction);
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    let placed: { name: string; path: string };
    try {
      if (!existsSync(row.path)) return fail(410, "file_missing");
      const tmp = join(dir, `.part-${randomUUID()}`);
      renameSync(row.path, tmp);
      placed = place(tmp, dir, row.name);
    } catch (e) { log(`drop: restore failed: ${(e as Error).message}`); return fail(500, "restore_failed"); }
    db.query("UPDATE drop_files SET removed_at = NULL, path = $path, name = $name WHERE id = $id").run({ path: placed.path, name: placed.name, id });
    await publish(id);
    return json({ file: present(byId(id)!) });
  }

  // ---- routing ----
  const inner = app.handle.bind(app);
  app.handle = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (url.pathname !== "/api/drop" && !url.pathname.startsWith("/api/drop/")) return inner(req);
    const segs = url.pathname.split("/").slice(3); // after /api/drop
    const m = req.method;
    try {
      let res: Response;
      if (segs.length === 0) {
        if (m !== "GET") return fail(405, "method_not_allowed");
        res = checkHost(req, hosts) ?? checkRead(req) ?? list(url);
      } else if (url.pathname === UPLOAD_PATH) {
        res = m === "POST" ? await upload(req, url) : fail(405, "method_not_allowed");
      } else if (segs[0] === "devices" && segs.length === 1) {
        res = m === "GET" ? (checkHost(req, hosts) ?? checkRead(req) ?? listDevices()) : m === "POST" ? await hello(req) : fail(405, "method_not_allowed");
      } else if (segs[0] === "from-box" && segs.length === 1) {
        res = m === "POST" ? await fromBox(req) : fail(405, "method_not_allowed");
      } else if (/^\d+$/.test(segs[0]!)) {
        const id = Number(segs[0]);
        const sub = segs[1];
        if (segs.length === 1 && m === "GET") res = checkHost(req, hosts) ?? checkRead(req) ?? (byId(id) && byId(id)!.removed_at === null ? json({ file: present(byId(id)!) }) : fail(404, "not_found"));
        else if (sub === "file" && segs.length === 2 && (m === "GET" || m === "HEAD")) res = checkHost(req, hosts) ?? checkRead(req) ?? download(req, url, id);
        else if ((segs.length === 1 && m === "DELETE") || (segs.length === 2 && m === "POST" && (sub === "seen" || sub === "remove" || sub === "restore"))) {
          const bad = checkJson(req);
          if (bad) return bad;
          res = sub === "seen" ? await mark(id) : sub === "restore" ? await restore(id) : await remove(id);
        } else res = fail(m === "GET" || m === "POST" || m === "DELETE" ? 404 : 405, "not_found");
      } else res = fail(404, "not_found");
      for (const [k, v] of Object.entries(SECURITY_HEADERS)) if (!res.headers.has(k)) res.headers.set(k, v);
      return res;
    } catch (e) {
      log(`${m} ${url.pathname} failed: ${(e as Error).message}`);
      return fail(500, "internal_error");
    }
  };

  return { root, publish, maxBytes };
}
