// Byte ranges (RFC 9110 §14): iPhone Safari asks for audio with "Range: bytes=0-1" and won't play
// a file answered with a plain 200. Covers the parser, the response helper, and the three places
// the hub serves files: the app (public/), /voice/ and /review/.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app";
import { openDb, Subscriptions } from "../src/db";
import { generateVapidKeys, loadVapid } from "../src/push/vapid";
import { fileResponse, parseRange } from "../src/range";
import { serveReview } from "../src/voice/review";

const tmp = mkdtempSync(join(tmpdir(), "hub-range-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("parseRange", () => {
  test("single ranges, open ends and suffixes", () => {
    expect(parseRange("bytes=0-1", 10)).toEqual({ start: 0, end: 1 });
    expect(parseRange("bytes=4-", 10)).toEqual({ start: 4, end: 9 });
    expect(parseRange("bytes=-3", 10)).toEqual({ start: 7, end: 9 });
    expect(parseRange("bytes=-30", 10)).toEqual({ start: 0, end: 9 });
    expect(parseRange("bytes=2-100", 10)).toEqual({ start: 2, end: 9 });
    expect(parseRange(" Bytes = 1 - 2 ", 10)).toEqual({ start: 1, end: 2 });
  });
  test("whole file for no header, other units, multi-range and nonsense", () => {
    expect(parseRange(null, 10)).toBeNull();
    expect(parseRange("items=0-1", 10)).toBeNull();
    expect(parseRange("bytes=0-1,4-5", 10)).toBeNull();
    expect(parseRange("bytes=5-2", 10)).toBeNull();
    expect(parseRange("bytes=-", 10)).toBeNull();
    expect(parseRange("bytes=a-b", 10)).toBeNull();
  });
  test("unsatisfiable past the end, for a zero suffix and for an empty file", () => {
    expect(parseRange("bytes=10-", 10)).toBe("unsatisfiable");
    expect(parseRange("bytes=-0", 10)).toBe("unsatisfiable");
    expect(parseRange("bytes=0-1", 0)).toBe("unsatisfiable");
  });
});

describe("fileResponse", () => {
  const bytes = new TextEncoder().encode("0123456789");
  const req = (h: Record<string, string> = {}, method = "GET") => new Request("http://x/f.mp3", { method, headers: h });
  test("206 with Content-Range, Content-Length and Accept-Ranges", async () => {
    const r = fileResponse(req({ Range: "bytes=0-1" }), bytes, { "Content-Type": "audio/mpeg" }, '"a-1"');
    expect(r.status).toBe(206);
    expect(r.headers.get("content-range")).toBe("bytes 0-1/10");
    expect(r.headers.get("content-length")).toBe("2");
    expect(r.headers.get("accept-ranges")).toBe("bytes");
    expect(r.headers.get("content-type")).toBe("audio/mpeg");
    expect(r.headers.get("etag")).toBe('"a-1"');
    expect(await r.text()).toBe("01");
  });
  test("a plain GET is a 200 that says ranges work", async () => {
    const r = fileResponse(req(), bytes, {}, '"a-1"');
    expect(r.status).toBe(200);
    expect(r.headers.get("accept-ranges")).toBe("bytes");
    expect(await r.text()).toBe("0123456789");
  });
  test("416 past the end", () => {
    const r = fileResponse(req({ Range: "bytes=20-" }), bytes, {});
    expect(r.status).toBe(416);
    expect(r.headers.get("content-range")).toBe("bytes */10");
  });
  test("If-Range: same strong ETag gives the range, anything else the whole file", async () => {
    expect(fileResponse(req({ Range: "bytes=2-3", "If-Range": '"a-1"' }), bytes, {}, '"a-1"').status).toBe(206);
    expect(fileResponse(req({ Range: "bytes=2-3", "If-Range": '"old"' }), bytes, {}, '"a-1"').status).toBe(200);
    expect(fileResponse(req({ Range: "bytes=2-3", "If-Range": 'W/"a-1"' }), bytes, {}, 'W/"a-1"').status).toBe(200);
    expect(fileResponse(req({ Range: "bytes=2-3", "If-Range": "Wed, 09 Dec 2026 10:00:00 GMT" }), bytes, {}, '"a-1"').status).toBe(200);
  });
  test("HEAD with a range has the headers and no body", async () => {
    const r = fileResponse(req({ Range: "bytes=0-1" }, "HEAD"), bytes, {}, '"a-1"');
    expect(r.status).toBe(206);
    expect(r.headers.get("content-range")).toBe("bytes 0-1/10");
    expect(await r.text()).toBe("");
  });
});

describe("where the hub serves files", () => {
  async function app() {
    const vapid = await loadVapid(await generateVapidKeys(), "https://argos.example.ts.net");
    return createApp({
      store: new Subscriptions(openDb(":memory:")), vapid, fetcher: async () => new Response(null, { status: 201 }),
      publicDir: join(import.meta.dir, "..", "public"), boxName: "Argos", log: () => {},
    });
  }
  test("the app's own files (public/) answer ranges, with a strong ETag", async () => {
    const a = await app();
    const full = await a.handle(new Request("http://127.0.0.1:11500/app.css"));
    expect(full.status).toBe(200);
    expect(full.headers.get("accept-ranges")).toBe("bytes");
    const etag = full.headers.get("etag")!;
    expect(etag.startsWith('"')).toBe(true);
    const text = await full.text();
    const part = await a.handle(new Request("http://127.0.0.1:11500/app.css", { headers: { Range: "bytes=0-9", "If-Range": etag } }));
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe(`bytes 0-9/${new TextEncoder().encode(text).byteLength}`);
    expect(await part.text()).toBe(text.slice(0, 10));
    expect(part.headers.get("content-security-policy")).toContain("media-src 'self' blob:");
  });
  test("/voice/ (the bridge for the app) answers ranges", async () => {
    const a = await app();
    const r = await a.handle(new Request("http://127.0.0.1:11500/voice/voice-bridge.js", { headers: { Range: "bytes=0-1" } }));
    expect(r.status).toBe(206);
    expect(r.headers.get("content-length")).toBe("2");
    expect((await a.handle(new Request("http://127.0.0.1:11500/voice/../app.ts"))).status).not.toBe(200);
  });
  test("/review/ files (the voice test clips) answer ranges, and If-Range works across requests", async () => {
    const reviewDir = join(tmp, "review"), webDir = join(tmp, "web");
    mkdirSync(join(reviewDir, "voices"), { recursive: true }); mkdirSync(webDir, { recursive: true });
    const mp3 = new Uint8Array(5000).map((_, i) => i % 251);
    writeFileSync(join(reviewDir, "voices", "a.mp3"), mp3);
    const dirs = { reviewDir, webDir };
    const get = (h: Record<string, string> = {}, method = "GET") => serveReview(new Request("http://x/review/voices/a.mp3", { method, headers: h }), "/review/voices/a.mp3", dirs);
    const probe = get({ Range: "bytes=0-1" });
    expect(probe.status).toBe(206);
    expect(probe.headers.get("content-type")).toBe("audio/mpeg");
    expect(probe.headers.get("content-range")).toBe("bytes 0-1/5000");
    expect(probe.headers.get("accept-ranges")).toBe("bytes");
    expect(new Uint8Array(await probe.arrayBuffer())).toEqual(mp3.slice(0, 2));
    const etag = probe.headers.get("etag")!;
    expect(etag.startsWith('"')).toBe(true);
    const rest = get({ Range: "bytes=2-", "If-Range": etag });
    expect(rest.status).toBe(206);
    expect(new Uint8Array(await rest.arrayBuffer())).toEqual(mp3.slice(2));
    expect(get({ "If-None-Match": etag }).status).toBe(304);
    expect(get({ "If-None-Match": "W/" + etag }).status).toBe(304);   // what the old weak tag revalidates to
    expect(get({ Range: "bytes=9000-" }).status).toBe(416);
    const head = get({}, "HEAD");
    expect(head.status).toBe(200);
    expect(head.headers.get("accept-ranges")).toBe("bytes");
    expect(get().headers.get("content-security-policy")).toContain("media-src");
  });
});
