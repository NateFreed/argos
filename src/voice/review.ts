// /review/: the design prototypes, served on the tailnet so their mics work (claude.ai's
// artifact sandbox blocks the microphone). The pages live outside git in
// ~/.local/share/argos/review/ and are copied in with scp at any time, so each request reads
// the disk. voice-bridge.js, voice-test.html and vendor/ come from the repo (src/voice/web/).
// vendor/ holds the pinned speech detector (onnxruntime-web 1.22.0 and Silero VAD v6), served
// with a long cache since each version has its own folder.
//
// Headers differ from the app's: the prototypes are single files with inline <style> and
// <script>, may frame each other (same origin only), and need the mic.

import { realpathSync, statSync, readFileSync } from "node:fs";
import { extname, join, sep } from "node:path";
import { fileResponse } from "../range";

export const REPO_FILES = new Set(["voice-bridge.js", "voice-test.html"]);
const fromRepo = (rel: string) => REPO_FILES.has(rel) || rel.startsWith("vendor/");

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8", ".md": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".webp": "image/webp", ".avif": "image/avif", ".ico": "image/x-icon",
  ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4", ".ogg": "audio/ogg",
  ".mp4": "video/mp4", ".webm": "video/webm", ".pdf": "application/pdf",
  ".webmanifest": "application/manifest+json",
  ".wasm": "application/wasm", ".onnx": "application/octet-stream",
};

export const REVIEW_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  // Same-origin frames inherit the mic (its default allowlist is 'self').
  "Permissions-Policy": "microphone=(self), camera=(), geolocation=()",
  "X-Frame-Options": "SAMEORIGIN",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; " +
    "worker-src 'self' blob:; frame-src 'self'; frame-ancestors 'self'; object-src 'none'; base-uri 'none'; form-action 'none'",
  "Cache-Control": "no-cache",
};

/** The file a /review/ URL path names, relative to the folder, or null if it isn't allowed. */
export function reviewRelPath(pathname: string): string | null {
  if (!pathname.startsWith("/review/")) return null;
  let rel: string;
  try { rel = decodeURIComponent(pathname.slice("/review/".length)); } catch { return null; }
  if (rel === "" || rel.endsWith("/")) rel += "index.html";
  if (rel.includes("\0") || rel.includes("\\")) return null;
  const parts = rel.split("/");
  if (parts.some(p => p === "" || p === "." || p === ".." || p.startsWith("."))) return null;
  return parts.join("/");
}

function notFound(): Response {
  return new Response("Not found", { status: 404, headers: { ...REVIEW_HEADERS, "Content-Type": "text/plain; charset=utf-8" } });
}

export function serveReview(req: Request, pathname: string, dirs: { reviewDir: string; webDir: string }): Response {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405, headers: { ...REVIEW_HEADERS, Allow: "GET, HEAD" } });
  }
  if (pathname === "/review") return new Response(null, { status: 301, headers: { ...REVIEW_HEADERS, Location: "/review/" } });
  const rel = reviewRelPath(pathname);
  if (!rel) return notFound();

  const base = fromRepo(rel) ? dirs.webDir : dirs.reviewDir;
  let file: string, size: number, mtime: number;
  try {
    const root = realpathSync(base);
    file = realpathSync(join(root, rel));
    if (!file.startsWith(root + sep)) return notFound(); // a symlink pointing out of the folder
    const st = statSync(file);
    if (!st.isFile()) return notFound();
    size = st.size; mtime = st.mtimeMs;
  } catch { return notFound(); }

  // Size and modification time as a strong validator (as nginx does), so If-Range works for the
  // Range requests iPhone Safari makes for audio (bytes=0-1 first; a plain 200 there won't play).
  const etag = `"${size.toString(16)}-${Math.floor(mtime).toString(16)}"`;
  const headers: Record<string, string> = {
    ...REVIEW_HEADERS,
    "Content-Type": TYPES[extname(file).toLowerCase()] ?? "application/octet-stream",
    ...(rel.startsWith("vendor/") ? { "Cache-Control": "public, max-age=31536000, immutable" } : {}),
  };
  const inm = req.headers.get("if-none-match");
  if (inm && (inm === etag || inm === `W/${etag}`)) return new Response(null, { status: 304, headers: { ...headers, ETag: etag } });
  let body: Uint8Array;
  try { body = new Uint8Array(readFileSync(file)); } catch { return notFound(); }
  return fileResponse(req, body, headers, etag);
}
