import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { DROP_MAX_REQUEST, guardBodies, parseRange, registerDrop, sanitizeName, type DropOptions } from "../src/drop/index";
import { checkBodySize, NON_UPLOAD_MAX } from "../src/drop/limit";
import { tools } from "../src/drop/mcp-tools";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "drop-test-")); dirs.push(d); return d; };

const HOST = "argos.example.ts.net";
const ORIGIN = `https://${HOST}`;
const SAME = { Host: HOST, Origin: ORIGIN, "Sec-Fetch-Site": "same-origin" };

function setup(o: DropOptions = {}) {
  const base = tmp();
  const root = join(base, "Drop");
  const db = new Database(":memory:", { strict: true });
  const posted: { url: string; body: any }[] = [];
  const events: (number | null | undefined)[] = [];
  const app = {
    handle: async (req: Request): Promise<Response> => {
      const u = new URL(req.url);
      if (u.pathname.startsWith("/api/threads/")) { posted.push({ url: u.pathname, body: await req.json() }); return Response.json({ id: 1 }, { status: 201 }); }
      return new Response("inner", { status: 404 });
    },
  };
  const drop = registerDrop(app, db, { root, hosts: [HOST], publish: (_k, id) => void events.push(id), log: () => {}, freeBytes: () => 500 * 1024 ** 3, ...o });
  const up = (name: string, body: BodyInit, dest = "inbox", headers: Record<string, string> = {}) =>
    app.handle(new Request(`http://127.0.0.1:11500/api/drop/upload?dest=${encodeURIComponent(dest)}`, {
      method: "POST", headers: { ...SAME, "X-Drop": "1", "X-Drop-Name": encodeURIComponent(name), "Content-Type": "application/octet-stream", ...headers }, body,
    }));
  const get = (path: string, headers: Record<string, string> = {}) => app.handle(new Request(`http://127.0.0.1:11500${path}`, { headers: { Host: HOST, "Sec-Fetch-Site": "same-origin", ...headers } }));
  const post = (path: string, body: unknown = {}, method = "POST") =>
    app.handle(new Request(`http://127.0.0.1:11500${path}`, { method, headers: { ...SAME, "Content-Type": "application/json" }, body: JSON.stringify(body) }));
  return { base, root: drop.root, db, app, drop, posted, events, up, get, post };
}

describe("names", () => {
  test("sanitizeName strips paths, dot files, control characters; caps length; keeps extension", () => {
    expect(sanitizeName("../../etc/passwd")).toBe("passwd");
    expect(sanitizeName("C:\\Users\\n\\scan.pdf")).toBe("scan.pdf");
    expect(sanitizeName(".bashrc")).toBe("bashrc");
    expect(sanitizeName("...")).toBe("file");
    expect(sanitizeName("")).toBe("file");
    expect(sanitizeName("a\u0000b\nc.txt")).toBe("a_b_c.txt");
    expect(sanitizeName("evil\u202etxt.exe")).toBe("evil_txt.exe");
    const long = sanitizeName("x".repeat(400) + ".zip");
    expect([...long].length).toBeLessThanOrEqual(120);
    expect(long.endsWith(".zip")).toBe(true);
    expect(sanitizeName("Café résumé.pdf")).toBe("Café résumé.pdf");
  });
  test("parseRange", () => {
    expect(parseRange(null, 100)).toBe("none");
    expect(parseRange("bytes=0-9", 100)).toEqual([0, 9]);
    expect(parseRange("bytes=90-", 100)).toEqual([90, 99]);
    expect(parseRange("bytes=-10", 100)).toEqual([90, 99]);
    expect(parseRange("bytes=50-500", 100)).toEqual([50, 99]);
    expect(parseRange("bytes=100-", 100)).toBeNull();
    expect(parseRange("bytes=0-1,5-6", 100)).toBe("none");
  });
});

describe("upload", () => {
  test("streams a file to disk, records it, lists it and downloads it", async () => {
    const { up, get, root, events, db } = setup();
    const res = await up("Photo 1.png", new Uint8Array(5000).fill(7), "inbox", { "Content-Type": "image/png" });
    expect(res.status).toBe(201);
    const { file } = await res.json() as any;
    expect(file).toMatchObject({ name: "Photo 1.png", size: 5000, type: "image/png", dest: "inbox", direction: "sent", new: false, inline: true });
    expect(readFileSync(join(root, "sent", "Photo 1.png")).length).toBe(5000);
    expect(readdirSync(join(root, "sent")).some(n => n.startsWith(".part-"))).toBe(false);
    expect(events).toEqual([file.id]);
    const row = db.query("SELECT * FROM drop_files").get() as any;
    expect(row.path).toBe(join(root, "sent", "Photo 1.png"));
    const list = await (await get("/api/drop?direction=sent")).json() as any;
    expect(list.files.map((f: any) => f.name)).toEqual(["Photo 1.png"]);
    const dl = await get(file.url);
    expect(dl.status).toBe(200);
    expect(dl.headers.get("content-disposition")).toStartWith("inline;");
    expect(dl.headers.get("accept-ranges")).toBe("bytes");
    expect(dl.headers.get("content-security-policy")).toContain("sandbox");
    expect((await dl.arrayBuffer()).byteLength).toBe(5000);
  });

  test("the name is sanitised and made unique", async () => {
    const { up, root } = setup();
    await up("../../.secret.txt", "a");
    const r2 = await (await up("secret.txt", "b")).json() as any;
    const r3 = await (await up("secret.txt", "c")).json() as any;
    expect(r2.file.name).toBe("secret (2).txt");
    expect(r3.file.name).toBe("secret (3).txt");
    expect(readdirSync(join(root, "sent")).sort()).toEqual(["secret (2).txt", "secret (3).txt", "secret.txt"]);
    expect(readFileSync(join(root, "sent", "secret.txt"), "utf8")).toBe("a");
  });

  test("download: ranges, attachment for non-previewable types and for downloads, 416", async () => {
    const { up, get } = setup();
    const a = (await (await up("part.zip", "0123456789")).json() as any).file;
    const full = await get(a.url);
    expect(full.headers.get("content-disposition")).toStartWith("attachment;");
    const r = await get(a.url, { Range: "bytes=2-4" });
    expect(r.status).toBe(206);
    expect(r.headers.get("content-range")).toBe("bytes 2-4/10");
    expect(await r.text()).toBe("234");
    expect((await get(a.url, { Range: "bytes=-3" })).headers.get("content-range")).toBe("bytes 7-9/10");
    expect((await get(a.url, { Range: "bytes=50-" })).status).toBe(416);
    const pdf = (await (await up("x.pdf", "%PDF")).json() as any).file;
    expect((await get(pdf.url)).headers.get("content-disposition")).toStartWith("inline;");
    expect((await get(pdf.url + "?download=1")).headers.get("content-disposition")).toStartWith("attachment;");
    const svg = (await (await up("x.svg", "<svg onload=alert(1)/>")).json() as any).file;
    expect((await get(svg.url)).headers.get("content-disposition")).toStartWith("attachment;");
    const html = (await (await up("x.html", "<script>1</script>")).json() as any).file;
    expect((await get(html.url)).headers.get("content-disposition")).toStartWith("attachment;");
  });

  test("same-origin checks and the X-Drop header; JSON content type is not required", async () => {
    const { up, app } = setup();
    expect((await up("a.txt", "x", "inbox", { "X-Drop": "0" })).status).toBe(400);
    expect((await up("a.txt", "x", "inbox", { "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    expect((await up("a.txt", "x", "inbox", { Origin: "https://evil.example" })).status).toBe(403);
    expect((await up("a.txt", "x", "inbox", { Host: "evil.example", Origin: "https://evil.example" })).status).toBe(403);
    expect((await up("a.txt", "x", "nowhere")).status).toBe(400);
    expect((await up("a.txt", "x", "project:../x")).status).toBe(400);
    expect((await up("a.txt", "")).status).toBe(400);
    expect((await up("a.txt", "x")).status).toBe(201);
    const noHeader = await app.handle(new Request("http://127.0.0.1/api/drop/upload", { method: "POST", headers: { ...SAME }, body: "x" }));
    expect(noHeader.status).toBe(400);
  });

  test("size cap by Content-Length and while streaming; free-disk check", async () => {
    const small = setup({ maxBytes: 100 });
    expect((await small.up("a.bin", new Uint8Array(101), "inbox", { "Content-Length": "101" })).status).toBe(413);
    const stream = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(60)); c.enqueue(new Uint8Array(60)); c.close(); } });
    const r = await small.app.handle(new Request("http://127.0.0.1/api/drop/upload", { method: "POST", headers: { ...SAME, "X-Drop": "1", "X-Drop-Name": "s.bin" }, body: stream, duplex: "half" } as any));
    expect(r.status).toBe(413);
    expect(readdirSync(join(small.root, "sent")).length).toBe(0);
    const full = setup({ freeBytes: () => 1024 * 1024 * 1024 + 50, minFree: 1024 ** 3 });
    expect((await full.up("a.bin", new Uint8Array(100), "inbox", { "Content-Length": "100" })).status).toBe(507);
    expect((await full.up("a.bin", new Uint8Array(10), "inbox", { "Content-Length": "10" })).status).toBe(201);
  });

  test("destinations: secretary and project post a file message; the inbox does not", async () => {
    const t = setup({ projectDir: id => (id === "recipes" ? join(tmp(), "recipes-folder") : null) });
    const s = (await (await t.up("syllabus.pdf", "%PDF", "secretary")).json() as any).file;
    expect(t.posted.at(-1)!.url).toBe("/api/threads/secretary/messages");
    expect(t.posted.at(-1)!.body).toMatchObject({ kind: "file", wake: false, meta: { drop_id: s.id, name: "syllabus.pdf" } });
    expect(existsSync(join(t.root, "secretary", "syllabus.pdf"))).toBe(true);
    const p = (await (await t.up("sketch.jpg", "x", "project:recipes")).json() as any).file;
    expect(t.posted.at(-1)!.url).toBe("/api/threads/builder%3Arecipes/messages");
    expect(p.dest).toBe("project:recipes");
    const row = t.db.query("SELECT path FROM drop_files WHERE id = $id").get({ id: p.id }) as any;
    expect(row.path.endsWith(join("recipes-folder", "drop", "sketch.jpg"))).toBe(true);
    const noted = await (await t.up("deadlines.pdf", "%PDF", "secretary", { "X-Drop-Note": encodeURIComponent("Add these deadlines") })).json() as any;
    expect(noted.file.note).toBe("Add these deadlines");
    expect(t.posted.at(-1)!.body.text).toBe("Add these deadlines");
    const q = setup();
    await q.up("loose.txt", "x", "project:other");
    expect(existsSync(join(q.root, "projects", "other", "loose.txt"))).toBe(true);
    const n = q.posted.length;
    await q.up("n.txt", "x", "inbox");
    expect(q.posted.length).toBe(n);
    const w = await q.app.handle(new Request("http://127.0.0.1/api/drop/upload?dest=secretary&wake=1", { method: "POST", headers: { ...SAME, "X-Drop": "1", "X-Drop-Name": "w.txt" }, body: "x" }));
    expect(w.status).toBe(201);
    expect(q.posted.at(-1)!.body.wake).toBe(true);
  });

  test("a pasted image: Study gets its own folder and thread; a project file goes to the thread it was sent from; agents get the path", async () => {
    const t = setup();
    const st = (await (await t.up("Pasted image 2026-12-09 13.45.10.png", "png", "study")).json() as any).file;
    expect(st.dest).toBe("study");
    expect(t.posted.at(-1)!.url).toBe("/api/threads/study/messages");
    expect(t.posted.at(-1)!.body.meta.path).toBe(join(t.root, "study", "Pasted image 2026-12-09 13.45.10.png"));
    const thread = (name: string, want: string) => t.app.handle(new Request(`http://127.0.0.1/api/drop/upload?dest=project:bench&thread=${encodeURIComponent(want)}`, { method: "POST", headers: { ...SAME, "X-Drop": "1", "X-Drop-Name": name }, body: "x" }));
    expect((await thread("a.png", "builder:bench:model-scout")).status).toBe(201);
    expect(t.posted.at(-1)!.url).toBe("/api/threads/builder%3Abench%3Amodel-scout/messages");
    await thread("b.png", "builder:other:x");       // another project's thread: back to this project's coordinator
    expect(t.posted.at(-1)!.url).toBe("/api/threads/builder%3Abench/messages");
    await thread("c.png", "secretary");
    expect(t.posted.at(-1)!.url).toBe("/api/threads/builder%3Abench/messages");
  });
});

describe("from the box, seen, remove", () => {
  test("agent files: allowed folders only, new badge, seen, trash and restore", async () => {
    const t = setup({ agentRoots: [] });
    const work = join(t.base, "work");
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, "report.zip"), "PK x");
    const prev = process.env.HOME;
    // a folder under HOME that is the caller's cwd is allowed
    process.env.HOME = t.base;
    const t2 = setup({ root: join(t.base, "Drop") });
    process.env.HOME = prev;
    const ok = await t2.post("/api/drop/from-box", { path: "report.zip", cwd: work, note: "v3" });
    expect(ok.status).toBe(201);
    const file = (await ok.json() as any).file;
    expect(file).toMatchObject({ name: "report.zip", direction: "from_box", dest: "inbox", new: true, note: "v3" });
    expect(readFileSync(join(t2.root, "from-box", "report.zip"), "utf8")).toBe("PK x");
    expect((await (await t2.get("/api/drop")).json() as any).new).toBe(1);
    await t2.post(`/api/drop/${file.id}/seen`);
    expect((await (await t2.get("/api/drop")).json() as any).new).toBe(0);
    // twice: unique name
    const again = (await (await t2.post("/api/drop/from-box", { path: join(work, "report.zip"), cwd: work })).json() as any).file;
    expect(again.name).toBe("report (2).zip");
    // trash
    const rm = await t2.post(`/api/drop/${file.id}`, {}, "DELETE");
    expect(rm.status).toBe(200);
    expect(existsSync(join(t2.root, ".trash", `${file.id}-report.zip`))).toBe(true);
    expect(existsSync(join(t2.root, "from-box", "report.zip"))).toBe(false);
    expect((await (await t2.get("/api/drop")).json() as any).files.map((f: any) => f.id)).toEqual([again.id]);
    expect((await t2.get(file.url)).status).toBe(404);
    const back = await t2.post(`/api/drop/${file.id}/restore`);
    expect((await back.json() as any).file.name).toBe("report.zip");
    expect(existsSync(join(t2.root, "from-box", "report.zip"))).toBe(true);
  });

  test("refuses paths outside the working folders, hidden files, key files and symlink escapes", async () => {
    const base = tmp();
    const prev = process.env.HOME, prevSectors = process.env.HUB_SECTORS_DIR;
    process.env.HOME = base;
    process.env.HUB_SECTORS_DIR = join(base, "sectors");
    const t = setup({ root: join(base, "Drop") });
    process.env.HOME = prev;
    if (prevSectors === undefined) delete process.env.HUB_SECTORS_DIR; else process.env.HUB_SECTORS_DIR = prevSectors;
    mkdirSync(join(base, "sectors"), { recursive: true });
    mkdirSync(join(base, ".config", "argos"), { recursive: true });
    mkdirSync(join(base, "elsewhere"), { recursive: true });
    writeFileSync(join(base, ".config", "argos", "hub.env"), "SECRET=1");
    writeFileSync(join(base, "elsewhere", "a.txt"), "a");
    writeFileSync(join(base, "sectors", ".hidden.txt"), "a");
    writeFileSync(join(base, "sectors", "server.pem"), "a");
    writeFileSync(join(base, "sectors", "ok.txt"), "ok");
    symlinkSync(join(base, ".config", "argos", "hub.env"), join(base, "sectors", "link.txt"));
    const send = (p: string, extra: any = {}) => t.post("/api/drop/from-box", { path: p, ...extra });
    expect((await send(join(base, ".config", "argos", "hub.env"))).status).toBe(403);
    expect((await send(join(base, ".config", "argos", "hub.env"), { cwd: join(base, ".config") })).status).toBe(403);
    expect((await send("/etc/passwd")).status).toBe(403);
    expect((await send(join(base, "elsewhere", "a.txt"))).status).toBe(403);
    expect((await send(join(base, "sectors", ".hidden.txt"))).status).toBe(403);
    expect((await send(join(base, "sectors", "server.pem"))).status).toBe(403);
    expect((await send(join(base, "sectors", "link.txt"))).status).toBe(403);
    expect((await send(join(base, "sectors", "../elsewhere/a.txt"))).status).toBe(403);
    expect((await send("relative.txt")).status).toBe(403);
    expect((await send(join(base, "sectors", "missing.txt"))).status).toBe(404);
    expect((await send(join(base, "sectors"))).status).toBe(400);
    expect((await send(join(base, "sectors", "ok.txt"))).status).toBe(201);
    expect((await send(join(base, "elsewhere", "a.txt"), { cwd: join(base, "elsewhere") })).status).toBe(201); // the agent's own working folder
    expect((await send("x", { cwd: base })).status).toBe(403); // the home folder is not a working folder
  });

  test("the drop_file tool forwards to the hub", async () => {
    const calls: any[] = [];
    const out = await tools[0]!.handler({ path: "a.stl", note: "n" }, async (path, init) => { calls.push({ path, init }); return { file: { name: "a.stl", size: 3 } }; });
    expect(out).toContain("a.stl");
    expect(calls[0].path).toBe("/api/drop/from-box");
    expect(calls[0].init.body).toMatchObject({ path: "a.stl", note: "n" });
    expect(tools[0]!.name).toBe("drop_file");
    expect(tools[0]!.inputSchema.required).toEqual(["path"]);
  });

  test("project folders come from builder_projects when it exists; the app's own repo is never written to", async () => {
    const base = tmp();
    const t = setup();
    t.db.exec("CREATE TABLE builder_projects (id TEXT PRIMARY KEY, name TEXT, dir TEXT NOT NULL, workdir TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'normal')");
    t.db.query("INSERT INTO builder_projects VALUES ('recipes', 'recipes', $d, $d, 'normal'), ('self-app', 'NUC app', $r, $r, 'self-app')").run({ d: join(base, "recipes"), r: join(base, "repo") });
    const a = (await (await t.up("sketch.jpg", "x", "project:recipes")).json() as any).file;
    expect(existsSync(join(base, "recipes", "drop", "sketch.jpg"))).toBe(true);
    expect(a.dest).toBe("project:recipes");
    await t.up("spec.pdf", "x", "project:self-app");
    expect(existsSync(join(base, "repo"))).toBe(false);
    expect(existsSync(join(t.root, "projects", "self-app", "spec.pdf"))).toBe(true);
    // an agent may hand over a file from the project's folder
    mkdirSync(join(base, "recipes", "out"), { recursive: true });
    writeFileSync(join(base, "recipes", "out", "render.png"), "png");
    expect((await t.post("/api/drop/from-box", { path: join(base, "recipes", "out", "render.png") })).status).toBe(201);
  });

  test("write routes keep the JSON rule; other methods are refused", async () => {
    const t = setup();
    const f = (await (await t.up("a.txt", "x")).json() as any).file;
    const noJson = await t.app.handle(new Request(`http://127.0.0.1/api/drop/${f.id}/seen`, { method: "POST", headers: { ...SAME } }));
    expect(noJson.status).toBe(415);
    expect((await t.app.handle(new Request("http://127.0.0.1/api/drop", { method: "POST", headers: SAME }))).status).toBe(405);
    expect((await t.get("/api/drop/999")).status).toBe(404);
  });
});

describe("body limits", () => {
  const req = (init: RequestInit & { duplex?: string }, path = "/api/tasks") => new Request("http://127.0.0.1" + path, { method: "POST", ...init } as any);
  test("non-upload routes refuse big or length-less bodies; uploads pass", () => {
    expect(checkBodySize(req({ headers: { "content-length": String(NON_UPLOAD_MAX + 1) }, body: "x" }))?.status).toBe(413);
    expect(checkBodySize(req({ headers: { "content-length": "100" }, body: "x" }))).toBeNull();
    expect(checkBodySize(req({ headers: { "transfer-encoding": "chunked" }, body: new ReadableStream({ start(c) { c.close(); } }), duplex: "half" }))?.status).toBe(411);
    expect(checkBodySize(req({ headers: { "content-length": "99999999999" }, body: "x" }, "/api/drop/upload"))).toBeNull();
    expect(checkBodySize(new Request("http://127.0.0.1/api/health"))).toBeNull();
  });

  test("on a real server: 2 GB limit globally, but JSON routes still stop early", { timeout: 20000 }, async () => {
    const t = setup();
    let seen = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0, maxRequestBodySize: DROP_MAX_REQUEST,
      fetch: guardBodies(async req => { seen++; return t.app.handle(req); }),
    });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      // a 3 MB JSON body: refused before the handler runs
      const big = await fetch(base + "/api/tasks", { method: "POST", headers: { "Content-Type": "application/json" }, body: new Uint8Array(3 * 1024 * 1024) });
      expect(big.status).toBe(413);
      expect(seen).toBe(0);
      // chunked JSON, no length: refused
      // (the server answers 411 and drops the connection, so the client may see a reset or a stall instead of the status)
      const chunked = await fetch(base + "/api/tasks", { method: "POST", headers: { "Content-Type": "application/json" }, duplex: "half", signal: AbortSignal.timeout(1500), body: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("{}")); c.close(); } }) } as any).catch(() => null);
      if (chunked) expect(chunked.status).toBe(411);
      expect(seen).toBe(0);
      // a 12 MB upload goes through
      const data = new Uint8Array(12 * 1024 * 1024).map((_, i) => i % 251);
      const ok = await fetch(base + "/api/drop/upload?dest=inbox", { method: "POST", headers: { "X-Drop": "1", "X-Drop-Name": "big.bin", Host: HOST, Origin: ORIGIN }, body: data });
      expect(ok.status).toBe(201);
      const { file } = await ok.json() as any;
      const back = new Uint8Array(await (await fetch(base + file.url)).arrayBuffer());
      expect(back.length).toBe(data.length);
      expect(back[1234567]).toBe(data[1234567]!);
    } finally { server.stop(true); }
  });
});

describe("devices", () => {
  const A = "a".repeat(16), B = "b".repeat(16);
  const hello = (t: ReturnType<typeof setup>, id: string, name: string) => t.post("/api/drop/devices", { id, name, client: "Mac" });

  test("devices say hello, are listed, and rename", async () => {
    const t = setup();
    expect((await hello(t, A, "The owner's Mac")).status).toBe(200);
    await hello(t, B, "iPhone");
    await hello(t, A, "Desk Mac");
    const { devices } = await (await t.get("/api/drop/devices")).json() as any;
    expect(devices.map((d: any) => d.name).sort()).toEqual(["Desk Mac", "iPhone"]);
    expect((await t.post("/api/drop/devices", { id: "nope" })).status).toBe(400);
  });

  test("a file sent to a device is incoming and new there, Sent elsewhere, and pushes only to it", async () => {
    const pushes: any[] = [];
    const t = setup({ notifyDevice: async (id, n) => { pushes.push({ id, ...n }); return 1; } });
    await hello(t, A, "The owner's Mac"); await hello(t, B, "iPhone");
    const r = await t.up("pic.png", "hello", `device:${B}`, { "X-Drop-From": A });
    expect(r.status).toBe(201);
    const file = ((await r.json()) as any).file;
    expect(file.dest).toBe(`device:${B}`);
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toMatchObject({ id: B, url: `/#/drop/${file.id}`, title: "The owner's Mac sent you a file" });
    const mine = await (await t.get(`/api/drop?device=${B}`)).json() as any;
    expect(mine.new).toBe(1);
    expect(mine.files[0]).toMatchObject({ incoming: true, new: true, author: "The owner's Mac" });
    const sender = await (await t.get(`/api/drop?device=${A}`)).json() as any;
    expect(sender.new).toBe(0);
    expect(sender.files[0]).toMatchObject({ incoming: false, new: false });
    await t.post(`/api/drop/${file.id}/seen`);
    expect(((await (await t.get(`/api/drop?device=${B}`)).json()) as any).new).toBe(0);
  });

  test("unknown device is refused; agents' drop_file still goes to everyone", async () => {
    const t = setup();
    expect((await t.up("x.txt", "x", `device:${"c".repeat(16)}`)).status).toBe(404);
    expect((await t.up("x.txt", "x", "device:zz")).status).toBe(400);
    const dir = join(t.base, "Drop"); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "m.stl"), "solid");
    await t.post("/api/drop/from-box", { path: join(dir, "m.stl") });
    await hello(t, A, "Mac");
    const l = await (await t.get(`/api/drop?device=${A}`)).json() as any;
    expect(l.new).toBe(1);
    expect(l.files[0]).toMatchObject({ incoming: true, new: true });
  });
});

describe("push subscriptions per device", () => {
  test("a subscription keeps its device id across upserts", async () => {
    const { openDb, Subscriptions } = await import("../src/db");
    const db = openDb(":memory:");
    const subs = new Subscriptions(db);
    const base = { endpoint: "https://web.push.apple.com/x", p256dh: "k", auth: "a", label: "iPhone", userLogin: null };
    subs.upsert({ ...base, deviceId: "d".repeat(16) });
    expect(subs.upsert(base).device_id).toBe("d".repeat(16));
  });
});
