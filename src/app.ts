// HTTP routes. A plain fetch handler so the tests can call it without a socket.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, join, normalize, relative, sep } from "node:path";
import type { Subscriptions } from "./db";
import { decodeAuthSecret, importReceiverKey } from "./push/encrypt";
import { isPushServiceUrl, sendToAll, serviceName, type Fetcher, type Notice } from "./push/send";
import type { Vapid } from "./push/vapid";
import { fileResponse } from "./range";

export const TEST_NOTICE: Notice = {
  title: "Secretary",
  body: "Priority email from Prof. Hale about the essay extension",
  url: "/?from=notification",
};

export type AppDeps = {
  store: Subscriptions;
  vapid: Vapid;
  fetcher: Fetcher;
  publicDir: string;
  boxName: string;
  /** voice-bridge.js and the speech detector's vendor files, served at /voice/ (default src/voice/web). */
  voiceWebDir?: string;
  log?: (m: string) => void;
  /** Swapped in tests so delayed sends run at once. */
  later?: (fn: () => void, ms: number) => void;
};

const MAX_BODY = 8 * 1024;
const MAX_DELAY_S = 60;
const MAX_PENDING = 3;

// script-src: only the app's own files, no inline scripts. 'wasm-unsafe-eval' lets the speech
// detector (onnxruntime-web, /voice/vendor/) compile its WebAssembly; it allows no JS eval.
// media-src blob: is for spoken replies and brief audio played from fetched bytes.
// frame-src 'self': Builder opens artifacts in a frame; they are served with their own sandbox CSP.
export const CSP =
  "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self'; script-src 'self' 'wasm-unsafe-eval'; " +
  "connect-src 'self'; manifest-src 'self'; worker-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'";
const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "microphone=(self), camera=(), geolocation=()",
  "Content-Security-Policy": CSP,
};

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".wasm": "application/wasm",
  ".onnx": "application/octet-stream",
};

function respond(body: BodyInit | null, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { ...SECURITY_HEADERS, "Cache-Control": "no-cache", ...headers } });
}
function json(data: unknown, status = 200): Response {
  return respond(JSON.stringify(data), status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
}
const fail = (status: number, error: string) => json({ error }, status);

/** Reads every file under public/ once; the version is a hash of all of them, so any
    change to what the app ships changes version.txt and installed apps reload. */
function loadPublic(dir: string, boxName: string) {
  const files = new Map<string, Uint8Array>();
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else files.set("/" + relative(dir, p).split(sep).join("/"), new Uint8Array(readFileSync(p)));
    }
  };
  walk(dir);
  const enc = new TextEncoder();
  const fill = (path: string, value: string) => {
    const f = files.get(path);
    if (f) files.set(path, enc.encode(new TextDecoder().decode(f).replaceAll("%BOX_NAME%", value)));
  };
  fill("/index.html", escapeHtml(boxName));
  fill("/manifest.webmanifest", JSON.stringify(boxName).slice(1, -1));
  const h = createHash("sha256");
  for (const [path, bytes] of files) h.update(path).update(bytes);
  const version = h.digest("hex").slice(0, 12);
  files.set("/version.txt", enc.encode(version + "\n"));
  const etags = new Map<string, string>();
  for (const [path, bytes] of files) etags.set(path, `"${createHash("sha256").update(bytes).digest("hex").slice(0, 20)}"`);
  return { files, version, etags };
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
}

/** Rejects requests another site's page makes in the owner's browser (CSRF) and anything that isn't JSON. */
function checkPost(req: Request): Response | null {
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return fail(403, "cross_site");
  const origin = req.headers.get("origin");
  if (origin) {
    let o: string;
    try { o = new URL(origin).host; } catch { return fail(403, "bad_origin"); }
    const hosts = [req.headers.get("host"), req.headers.get("x-forwarded-host")].filter(Boolean);
    if (!hosts.includes(o)) return fail(403, "cross_origin");
  }
  if (!(req.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) return fail(415, "json_only");
  const len = Number(req.headers.get("content-length") || 0);
  if (len > MAX_BODY) return fail(413, "too_large");
  return null;
}

async function readJson(req: Request): Promise<Record<string, unknown> | "too_large" | null> {
  const text = await req.text();
  if (text.length > MAX_BODY) return "too_large";
  try {
    const v = JSON.parse(text || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch { return null; }
}

function cleanLabel(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.replace(/[^\p{L}\p{N} .,·()/+-]/gu, "").trim().slice(0, 60);
  return s || null;
}

/** /voice/: voice-bridge.js and vendor/ (the pinned speech detector) from the voice module's web
    folder, read from disk on each request. The app loads the bridge from here, so it doesn't
    depend on /review/. vendor/ is versioned by folder name, so it may be cached for a year. */
function serveVoiceFile(req: Request, path: string, dir: string): Response {
  const notFound = () => respond("Not found", 404, { "Content-Type": "text/plain; charset=utf-8" });
  let rel: string;
  try { rel = decodeURIComponent(path.slice("/voice/".length)); } catch { return notFound(); }
  const parts = rel.split("/");
  if (!rel || rel.includes("\0") || rel.includes("\\") || parts.some(p => p === "" || p === "." || p === ".." || p.startsWith("."))) return notFound();
  if (rel !== "voice-bridge.js" && !rel.startsWith("vendor/")) return notFound();
  let file: string, bytes: Uint8Array, st: ReturnType<typeof statSync>;
  try {
    const root = realpathSync(dir);
    file = realpathSync(join(root, rel));
    if (!file.startsWith(root + sep)) return notFound();
    st = statSync(file);
    if (!st.isFile()) return notFound();
    bytes = new Uint8Array(readFileSync(file));
  } catch { return notFound(); }
  const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  const headers = {
    ...SECURITY_HEADERS,
    "Content-Type": TYPES[extname(file).toLowerCase()] ?? "application/octet-stream",
    "Cache-Control": rel.startsWith("vendor/") ? "public, max-age=31536000, immutable" : "no-cache",
  };
  if (req.headers.get("if-none-match") === etag && !req.headers.get("range")) return new Response(null, { status: 304, headers: { ...headers, ETag: etag } });
  return fileResponse(req, bytes, headers, etag);
}

export function createApp(deps: AppDeps) {
  const log = deps.log ?? console.log;
  const OPENED_MAX_MS = 2 * 60_000;
  let lastOpened: { path: string; at: number } | null = null;
  const later = deps.later ?? ((fn, ms) => void setTimeout(fn, ms));
  const { files, version, etags } = loadPublic(deps.publicDir, deps.boxName);
  const voiceWebDir = deps.voiceWebDir ?? join(import.meta.dir, "voice", "web");
  let pending = 0;

  async function sendTest(onlyEndpoint: string | null) {
    const results = await sendToAll(deps.store, TEST_NOTICE, deps.vapid, deps.fetcher, { ttl: 60 * 60, urgency: "high" },
      onlyEndpoint ? s => s.endpoint === onlyEndpoint : undefined);
    for (const r of results) log(`push test -> #${r.id} ${r.label ?? "?"} (${r.service}): ${r.status}${r.removed ? " removed" : ""}${r.error ? " " + r.error : ""}`);
    return results;
  }

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path.startsWith("/api/")) {
      if (req.method === "GET" && path === "/api/health") return json({ ok: true, version, boxName: deps.boxName });
      if (req.method === "GET" && path === "/api/push/key") return json({ publicKey: deps.vapid.publicKey });
      if (req.method === "GET" && path === "/api/push/devices") {
        return json({
          devices: deps.store.all().map(s => ({
            id: s.id, label: s.label, service: serviceName(s.endpoint), tail: s.endpoint.slice(-16),
            user: s.user_login, createdAt: s.created_at, lastSentAt: s.last_sent_at, lastStatus: s.last_status, lastError: s.last_error,
          })),
        });
      }
      if (req.method !== "POST") return fail(404, "not_found");
      const bad = checkPost(req);
      if (bad) return bad;
      const body = await readJson(req);
      if (body === "too_large") return fail(413, "too_large");
      if (!body) return fail(400, "bad_json");

      if (path === "/api/push/subscribe") {
        const sub = body.subscription as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | undefined;
        const endpoint = sub?.endpoint, p256dh = sub?.keys?.p256dh, auth = sub?.keys?.auth;
        if (typeof endpoint !== "string" || typeof p256dh !== "string" || typeof auth !== "string") return fail(400, "subscription_missing");
        if (endpoint.length > 1024 || !isPushServiceUrl(endpoint)) return fail(400, "endpoint_not_allowed");
        try { await importReceiverKey(p256dh); decodeAuthSecret(auth); } catch (e) { return fail(400, (e as Error).message); }
        const userLogin = req.headers.get("tailscale-user-login")?.slice(0, 120) || null;
        // From the service worker's pushsubscriptionchange: the browser swapped this device's
        // subscription for a new one. Keep the old label and forget the old endpoint.
        const old = typeof body.replaces === "string" && body.replaces !== endpoint ? deps.store.byEndpoint(body.replaces) : null;
        const deviceId = typeof body.device === "string" && /^[a-f0-9]{8,40}$/.test(body.device) ? body.device : old?.device_id ?? null;
        const row = deps.store.upsert({ endpoint, p256dh, auth, label: cleanLabel(body.label) ?? old?.label ?? null, userLogin, deviceId });
        if (old) deps.store.remove(old.endpoint);
        log(`push subscribe #${row.id} ${row.label ?? "?"} (${serviceName(endpoint)})${userLogin ? " by " + userLogin : ""}`);
        return json({ ok: true, id: row.id });
      }

      // A notification tap, as the service worker saw it. Kept on the hub too (2 minutes) because on iOS
      // the worker's message to a page frozen in the background is often lost and a cold start can land
      // on the start URL: the page asks /api/push/opened/take when it starts and when it becomes visible.
      if (path === "/api/push/opened") {
        const p = typeof body.path === "string" && body.path.startsWith("/") && !body.path.startsWith("//") ? body.path.slice(0, 300) : null;
        if (!p) return fail(400, "bad_path");
        lastOpened = { path: p, at: Date.now() };
        log(`push tap -> ${p}`);
        return json({ ok: true });
      }
      if (path === "/api/push/opened/take") {
        const o = lastOpened && Date.now() - lastOpened.at < OPENED_MAX_MS ? lastOpened.path : null;
        lastOpened = null;
        return json({ path: o });
      }

      if (path === "/api/push/unsubscribe") {
        if (typeof body.endpoint !== "string") return fail(400, "endpoint_missing");
        const removed = deps.store.remove(body.endpoint);
        if (removed) log("push unsubscribe");
        return json({ ok: true, removed });
      }

      if (path === "/api/push/test") {
        const delay = body.delaySeconds === undefined ? 0 : Number(body.delaySeconds);
        if (!Number.isInteger(delay) || delay < 0 || delay > MAX_DELAY_S) return fail(400, "delay_out_of_range");
        const only = typeof body.endpoint === "string" ? body.endpoint : null;
        if (only && !deps.store.byEndpoint(only)) return fail(404, "not_subscribed");
        if (!only && deps.store.all().length === 0) return fail(409, "no_devices");
        if (delay === 0) return json({ ok: true, results: await sendTest(only) });
        if (pending >= MAX_PENDING) return fail(429, "too_many_pending");
        pending++;
        later(() => { sendTest(only).catch(e => log(`push test failed: ${e}`)).finally(() => pending--); }, delay * 1000);
        return json({ ok: true, scheduledInSeconds: delay }, 202);
      }
      return fail(404, "not_found");
    }

    if (req.method !== "GET" && req.method !== "HEAD") return respond("Method not allowed", 405);
    if (path === "/voice" || path.startsWith("/voice/")) return serveVoiceFile(req, path, voiceWebDir);
    const key = path === "/" ? "/index.html" : normalize(path).replaceAll("\\", "/");
    const bytes = files.get(key);
    if (!bytes) return respond("Not found", 404, { "Content-Type": "text/plain; charset=utf-8" });
    const ext = key.slice(key.lastIndexOf("."));
    if (req.headers.get("if-none-match") === etags.get(key) && !req.headers.get("range")) {
      return respond(null, 304, { ETag: etags.get(key)! });
    }
    return fileResponse(req, bytes, { ...SECURITY_HEADERS, "Cache-Control": "no-cache", "Content-Type": TYPES[ext] ?? "application/octet-stream" }, etags.get(key));
  }

  return { handle, version };
}
