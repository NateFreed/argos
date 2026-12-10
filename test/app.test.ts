import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createApp, TEST_NOTICE } from "../src/app";
import { openDb, Subscriptions } from "../src/db";
import type { Fetcher } from "../src/push/send";
import { generateVapidKeys, loadVapid } from "../src/push/vapid";
import { decrypt, newReceiver } from "./receiver";

const APPLE = "https://web.push.apple.com/QAbc-123";
const ORIGIN = "https://argos.example.ts.net";

async function makeApp() {
  const store = new Subscriptions(openDb(":memory:"));
  const vapid = await loadVapid(await generateVapidKeys(), ORIGIN);
  const calls: { url: string; body: Uint8Array }[] = [];
  const fetcher: Fetcher = async (url, init) => { calls.push({ url, body: init.body }); return new Response(null, { status: 201 }); };
  const timers: (() => void)[] = [];
  const logs: string[] = [];
  const app = createApp({
    store, vapid, fetcher, publicDir: join(import.meta.dir, "..", "public"), boxName: "Argos",
    log: m => logs.push(m), later: fn => timers.push(fn),
  });
  const get = (path: string) => app.handle(new Request(`http://127.0.0.1:11500${path}`));
  // What tailscale serve forwards from the installed app: same-origin JSON.
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    app.handle(new Request(`http://127.0.0.1:11500${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Host: "argos.example.ts.net", Origin: ORIGIN, "Sec-Fetch-Site": "same-origin", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }));
  return { app, store, vapid, calls, timers, logs, get, post };
}

async function subscription(endpoint = APPLE) {
  const r = await newReceiver();
  return { r, sub: { endpoint, expirationTime: null, keys: { p256dh: r.p256dh, auth: r.auth } } };
}

describe("app shell", () => {
  test("serves the page with the box name, security headers and no-cache", async () => {
    const { get } = await makeApp();
    const res = await get("/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    const html = await res.text();
    expect(html).toContain("<title>Argos</title>");
    expect(html).not.toContain("%BOX_NAME%");
  });

  test("manifest is standalone with icons; sw.js and version.txt are served", async () => {
    const { get, app } = await makeApp();
    const m = await get("/manifest.webmanifest");
    expect(m.headers.get("content-type")).toBe("application/manifest+json");
    const manifest = await m.json();
    expect(manifest.display).toBe("standalone");
    expect(manifest.name).toBe("Argos");
    expect(manifest.icons.some((i: { purpose: string }) => i.purpose === "maskable")).toBe(true);
    for (const i of manifest.icons) expect((await get(i.src)).status).toBe(200);
    expect((await get("/icons/apple-touch-icon.png")).status).toBe(200);
    expect((await get("/sw.js")).headers.get("content-type")).toContain("text/javascript");
    expect((await (await get("/version.txt")).text()).trim()).toBe(app.version);
    expect(app.version).toMatch(/^[0-9a-f]{12}$/);
  });

  test("every file the service worker pre-caches exists", async () => {
    const { get } = await makeApp();
    const sw = await (await get("/sw.js")).text();
    const shell = JSON.parse(sw.match(/const SHELL = (\[[^\]]+\])/)![1]!.replace(/'/g, '"').replace(/\s+/g, " "));
    for (const path of shell) expect([path, (await get(path)).status]).toEqual([path, 200]);
  });

  test("unknown paths are 404, and only GET reaches files", async () => {
    const { get, app } = await makeApp();
    expect((await get("/nope.js")).status).toBe(404);
    expect((await get("/../src/server.ts")).status).toBe(404);
    expect((await get("/api/nope")).status).toBe(404);
    expect((await app.handle(new Request("http://127.0.0.1/", { method: "DELETE" }))).status).toBe(405);
  });
});

describe("push API", () => {
  test("hands out the VAPID public key, never the private one", async () => {
    const { get, vapid } = await makeApp();
    const text = await (await get("/api/push/key")).text();
    expect(JSON.parse(text)).toEqual({ publicKey: vapid.publicKey });
    expect(text).not.toContain(vapid.privateKey);
  });

  test("subscribe stores the device once (upsert), with label and Tailscale login; unsubscribe removes it", async () => {
    const { post, get, store } = await makeApp();
    const { sub } = await subscription();
    const first = await post("/api/push/subscribe", { subscription: sub, label: "iPhone · Home Screen app" }, { "Tailscale-User-Login": "sam@example.com" });
    expect(first.status).toBe(200);
    expect((await post("/api/push/subscribe", { subscription: sub, label: "iPhone · Home Screen app" })).status).toBe(200);
    expect(store.all().length).toBe(1);

    const { devices } = await (await get("/api/push/devices")).json();
    expect(devices).toHaveLength(1);
    expect(devices[0].label).toBe("iPhone · Home Screen app");
    expect(devices[0].service).toBe("Apple");
    expect(devices[0]).not.toHaveProperty("endpoint");
    expect(devices[0]).not.toHaveProperty("auth");

    const off = await post("/api/push/unsubscribe", { endpoint: sub.endpoint });
    expect(await off.json()).toEqual({ ok: true, removed: true });
    expect(store.all()).toHaveLength(0);
  });

  test("records the Tailscale login that tailscale serve adds", async () => {
    const { post, store } = await makeApp();
    const { sub } = await subscription();
    await post("/api/push/subscribe", { subscription: sub }, { "Tailscale-User-Login": "sam@example.com" });
    expect(store.all()[0]!.user_login).toBe("sam@example.com");
  });

  test("refuses endpoints outside the push services and malformed keys", async () => {
    const { post, store } = await makeApp();
    const { sub } = await subscription();
    const bad = async (s: unknown, err: string) => {
      const res = await post("/api/push/subscribe", { subscription: s });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe(err);
    };
    await bad({ ...sub, endpoint: "http://127.0.0.1:11505/v1/audio/speech" }, "endpoint_not_allowed");
    await bad({ ...sub, endpoint: "https://evil.example/push" }, "endpoint_not_allowed");
    await bad({ ...sub, keys: { ...sub.keys, p256dh: "BAAA" } }, "p256dh_invalid");
    await bad({ ...sub, keys: { ...sub.keys, auth: "AAAA" } }, "auth_invalid");
    await bad({ endpoint: sub.endpoint }, "subscription_missing");
    expect(store.all()).toHaveLength(0);
  });

  test("blocks other sites (CSRF), non-JSON and oversize bodies", async () => {
    const { post } = await makeApp();
    const { sub } = await subscription();
    expect((await post("/api/push/subscribe", { subscription: sub }, { "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    expect((await post("/api/push/subscribe", { subscription: sub }, { Origin: "https://evil.example" })).status).toBe(403);
    expect((await post("/api/push/subscribe", { subscription: sub }, { "Content-Type": "text/plain" })).status).toBe(415);
    expect((await post("/api/push/subscribe", "x".repeat(9000))).status).toBe(413);
    expect((await post("/api/push/subscribe", "{not json")).status).toBe(400);
  });

  test("curl on the box itself (no Origin, no Sec-Fetch-Site) can send a test", async () => {
    const { app, post } = await makeApp();
    const { sub } = await subscription();
    await post("/api/push/subscribe", { subscription: sub });
    const res = await app.handle(new Request("http://127.0.0.1:11500/api/push/test", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    }));
    expect(res.status).toBe(200);
  });

  test("send test: the fixed text, encrypted for each device; tap opens the app", async () => {
    const { post, calls } = await makeApp();
    const a = await subscription(APPLE);
    const b = await subscription("https://fcm.googleapis.com/fcm/send/abc");
    await post("/api/push/subscribe", { subscription: a.sub, label: "iPhone · Home Screen app" });
    await post("/api/push/subscribe", { subscription: b.sub, label: "Linux · Chrome" });

    const res = await post("/api/push/test", { delaySeconds: 0, title: "ignored", body: "ignored" });
    expect(res.status).toBe(200);
    const { results } = await res.json();
    expect(results.map((r: { ok: boolean }) => r.ok)).toEqual([true, true]);
    expect(calls).toHaveLength(2);
    for (const c of calls) {
      const r = c.url === APPLE ? a.r : b.r;
      const got = JSON.parse(new TextDecoder().decode((await decrypt(c.body, r)).plaintext));
      expect(got).toEqual(TEST_NOTICE);
    }
    expect(TEST_NOTICE.body).toBe("Priority email from Prof. Hale about the essay extension");
    expect(TEST_NOTICE.url.startsWith("/")).toBe(true);
  });

  test("send test to one device only", async () => {
    const { post, calls } = await makeApp();
    const a = await subscription(APPLE);
    const b = await subscription("https://fcm.googleapis.com/fcm/send/abc");
    await post("/api/push/subscribe", { subscription: a.sub });
    await post("/api/push/subscribe", { subscription: b.sub });
    await post("/api/push/test", { endpoint: APPLE });
    expect(calls.map(c => c.url)).toEqual([APPLE]);
    expect((await post("/api/push/test", { endpoint: "https://web.push.apple.com/unknown" })).status).toBe(404);
  });

  test("delayed send (time to lock the phone) runs later; limits on delay and pending sends", async () => {
    const { post, calls, timers } = await makeApp();
    expect((await post("/api/push/test", {})).status).toBe(409); // nothing subscribed yet
    const { sub } = await subscription();
    await post("/api/push/subscribe", { subscription: sub });

    const res = await post("/api/push/test", { delaySeconds: 10 });
    expect(res.status).toBe(202);
    expect(calls).toHaveLength(0);
    timers.shift()!();
    await Bun.sleep(50);
    expect(calls).toHaveLength(1);

    expect((await post("/api/push/test", { delaySeconds: 61 })).status).toBe(400);
    expect((await post("/api/push/test", { delaySeconds: 1.5 })).status).toBe(400);
    for (let i = 0; i < 3; i++) expect((await post("/api/push/test", { delaySeconds: 5 })).status).toBe(202);
    expect((await post("/api/push/test", { delaySeconds: 5 })).status).toBe(429);
  });

  test("a renewed subscription (pushsubscriptionchange) keeps the label and drops the old endpoint", async () => {
    const { post, store } = await makeApp();
    const old = await subscription(APPLE + "-old");
    const fresh = await subscription(APPLE + "-new");
    await post("/api/push/subscribe", { subscription: old.sub, label: "iPhone · Home Screen app" });
    await post("/api/push/subscribe", { subscription: fresh.sub, replaces: old.sub.endpoint });
    const all = store.all();
    expect(all.map(s => [s.endpoint, s.label])).toEqual([[APPLE + "-new", "iPhone · Home Screen app"]]);
  });
});

describe("notification taps", () => {
  test("the worker reports a tap; the page takes it once; odd paths are refused", async () => {
    const { post, logs } = await makeApp();
    expect((await post("/api/push/opened", { path: "//evil.example/x" })).status).toBe(400);
    expect((await post("/api/push/opened", { path: "https://evil.example/" })).status).toBe(400);
    expect((await post("/api/push/opened", { path: "/#/secretary/briefs/2" })).status).toBe(200);
    expect(logs.some(l => l.includes("push tap -> /#/secretary/briefs/2"))).toBe(true);
    expect(await (await post("/api/push/opened/take", {})).json()).toEqual({ path: "/#/secretary/briefs/2" });
    expect(await (await post("/api/push/opened/take", {})).json()).toEqual({ path: null });
  });
});
