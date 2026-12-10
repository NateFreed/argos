// Turning mail on and off, and the watcher the hub runs itself: HUB_MAIL=off starts nothing and
// opens no socket; HUB_MAIL=on starts `bun src/mail/service/main.ts` as a child over a 0600 socket,
// and only with an accounts file nobody else can read.

import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../../src/app";
import { openDb, Subscriptions } from "../../src/db";
import { mailEnabled, registerMail, type MailHub, type MailOptions } from "../../src/mail";
import { generateVapidKeys, loadVapid } from "../../src/push/vapid";
import { rfc822 } from "./fake-imap";
import { fakeModel, HIGH, until } from "./helpers";

const ORIGIN = "https://argos.example.ts.net";
const cleanups: (() => unknown)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

async function hubWith(opts: MailOptions) {
  const db = openDb(":memory:");
  const store = new Subscriptions(db);
  const vapid = await loadVapid(await generateVapidKeys(), ORIGIN);
  const fetcher = async () => new Response(null, { status: 201 });
  const app = createApp({ store, vapid, fetcher, publicDir: join(import.meta.dir, "..", "..", "public"), boxName: "Argos", log: () => {} });
  const logs: string[] = [];
  const hub: MailHub = registerMail(app, db, {
    allowedHosts: ["argos.example.ts.net"], log: m => logs.push(m), seenEveryMs: false,
    notify: { push: { store, vapid, fetcher }, every: () => {}, timeZone: "UTC" },
    ...opts,
  });
  cleanups.push(() => hub.stop());
  const headers = { Host: "argos.example.ts.net", "Sec-Fetch-Site": "same-origin" };
  const get = async (path: string) => app.handle(new Request(`http://127.0.0.1:11500${path}`, { headers }));
  const post = (path: string, body: unknown) => app.handle(new Request(`http://127.0.0.1:11500${path}`, {
    method: "POST", body: JSON.stringify(body), headers: { ...headers, "Content-Type": "application/json", Origin: ORIGIN },
  }));
  return { hub, db, get, post, logs };
}

const tmp = () => mkdtempSync(join(tmpdir(), "argos-mail-switch-"));
function accountsFile(content: string, mode: number): string {
  const file = join(tmp(), "accounts.json");
  writeFileSync(file, content, { mode });
  chmodSync(file, mode);
  return file;
}

describe("HUB_MAIL", () => {
  test("only 'on' turns mail on; unset is off", () => {
    expect(mailEnabled({})).toBe(false);
    expect(mailEnabled({ HUB_MAIL: "off" })).toBe(false);
    expect(mailEnabled({ HUB_MAIL: "yes" })).toBe(false);
    expect(mailEnabled({ HUB_MAIL: "on" })).toBe(true);
    expect(mailEnabled({ HUB_MAIL: " ON " })).toBe(true);
  });

  test("off (the default): no watcher, no socket attempt, no triage; the routes say mail is off", async () => {
    const saved = { mail: process.env.HUB_MAIL, sock: process.env.HUB_MAIL_SOCKET };
    delete process.env.HUB_MAIL;
    // A socket that counts connections: nothing may knock.
    const dir = tmp();
    const sock = join(dir, "mail.sock");
    let knocks = 0;
    const server = createServer(s => { knocks++; s.destroy(); });
    await new Promise<void>(r => server.listen(sock, r));
    cleanups.push(() => server.close());
    process.env.HUB_MAIL_SOCKET = sock;
    cleanups.push(() => {
      if (saved.mail === undefined) delete process.env.HUB_MAIL; else process.env.HUB_MAIL = saved.mail;
      if (saved.sock === undefined) delete process.env.HUB_MAIL_SOCKET; else process.env.HUB_MAIL_SOCKET = saved.sock;
    });
    const model = fakeModel(() => HIGH);
    const env = await hubWith({ dataDir: dir, accountsFile: join(dir, "nope.json"), triage: { url: "http://model.test/v1", fetch: model.fetch, key: () => "" } });
    expect(env.hub.watcher).toBeNull();

    // A message stored some other way is listed, but nothing triages it.
    await env.hub.ingest({ type: "message", account: "personal", mailbox: "INBOX", uidvalidity: 1, uid: 1, receivedAt: Date.now(), size: 1, backfill: false, raw: Buffer.from(rfc822({ subject: "Hello" })).toString("base64") });
    await env.hub.triageIdle();
    await Bun.sleep(300);
    expect(knocks).toBe(0);
    expect(model.calls).toHaveLength(0);
    expect(env.hub.client.connected).toBe(false);

    expect(await (await env.get("/api/mail/accounts")).json()).toEqual({ enabled: false, error: null, connected: false, serviceVersion: null, accounts: [] });
    const items = (await (await env.get("/api/mail/items")).json()).items as { id: number; subject: string }[];
    expect(items.map(i => i.subject)).toEqual(["Hello"]);
    expect(await (await env.get(`/api/mail/items/${items[0]!.id}`)).json()).toMatchObject({ body: null, bodyError: "mail_off" });
    const draft = await env.post("/api/mail/drafts", { itemId: items[0]!.id, text: "x" });
    expect([draft.status, (await draft.json()).error]).toEqual([503, "mail_off"]);
    expect(env.logs.join("\n")).not.toMatch(/watcher|connect/);
  });

  test("on without a model: mail is stored and listed, just not sorted", async () => {
    const env = await hubWith({ enabled: true, connect: false, triage: { url: "" } });
    await env.hub.ingest({ type: "message", account: "personal", mailbox: "INBOX", uidvalidity: 1, uid: 1, receivedAt: Date.now(), size: 1, backfill: false, raw: Buffer.from(rfc822({ subject: "Hello" })).toString("base64") });
    await env.hub.triageIdle();
    const [item] = (await (await env.get("/api/mail/items")).json()).items;
    expect(item).toMatchObject({ subject: "Hello", priority: null, triage: { status: "pending", by: null } });
    expect(env.logs.join("\n")).toContain("no model configured");
  });
});

describe("the hub's own watcher (a child process)", () => {
  const on = (accounts: string, sock: string): MailOptions => ({
    enabled: true, accountsFile: accounts, socketPath: undefined, triage: false,
    watcher: { socketPath: sock, restartMinMs: 50, restartMaxMs: 200 },
  });
  const noExternal = () => {
    const saved = process.env.HUB_MAIL_SOCKET;
    delete process.env.HUB_MAIL_SOCKET;
    cleanups.push(() => { if (saved !== undefined) process.env.HUB_MAIL_SOCKET = saved; });
  };

  test("an accounts file others can read: nothing starts, and the app says why", async () => {
    noExternal();
    const file = accountsFile("[]", 0o644);
    const env = await hubWith(on(file, join(tmp(), "run", "mail.sock")));
    expect(env.hub.watcher!.running).toBe(false);
    expect(env.hub.client.connected).toBe(false);
    const r = await (await env.get("/api/mail/accounts")).json();
    expect(r).toMatchObject({ enabled: true, connected: false, accounts: [] });
    expect(r.error).toContain(`chmod 600 ${file}`);
  });

  test("a missing accounts file: the same, pointing at the docs", async () => {
    noExternal();
    const env = await hubWith(on(join(tmp(), "accounts.json"), join(tmp(), "mail.sock")));
    expect(env.hub.watcher!.running).toBe(false);
    expect((await (await env.get("/api/mail/accounts")).json()).error).toContain("docs/mail.md");
  });

  test("runs as a child over a 0600 socket in a 0700 directory, reports accounts, and stops with the hub", async () => {
    noExternal();
    const file = accountsFile(JSON.stringify([{ id: "personal", label: "Personal", host: "127.0.0.1", port: 1, user: "me@example.com", password: "app-password" }]), 0o600);
    const sock = join(tmp(), "run", "mail.sock");
    const env = await hubWith(on(file, sock));
    await until(() => env.hub.client.subscribed, 10_000, "subscribe to the child");
    expect(statSync(sock).mode & 0o777).toBe(0o600);
    expect(statSync(join(sock, "..")).mode & 0o777).toBe(0o700);
    // Nothing listens on port 1: the account backs off and says why; the password never shows.
    await until(async () => (await (await env.get("/api/mail/accounts")).json()).accounts[0]?.state === "backoff", 10_000, "backoff");
    const r = await (await env.get("/api/mail/accounts")).json();
    expect(r).toMatchObject({ enabled: true, error: null, connected: true, accounts: [{ id: "personal", label: "Personal", address: "me@example.com", state: "backoff" }] });
    expect(JSON.stringify(r)).not.toContain("app-password");
    expect(env.logs.some(l => l.startsWith("argos-mail") && l.includes("1 account(s)"))).toBe(true);
    expect(env.logs.join("\n")).not.toContain("app-password");

    env.hub.stop();
    expect(env.hub.watcher!.running).toBe(false);
    await until(() => !env.hub.client.connected, 5_000, "the child gone");
  }, 20_000);

  test("an accounts file that isn't valid JSON: the child refuses it, the hub doesn't restart it, and says why without quoting it", async () => {
    noExternal();
    const file = accountsFile(`[{"id": "x", "password": "hunter2",}]`, 0o600);
    const env = await hubWith(on(file, join(tmp(), "mail.sock")));
    await until(() => env.hub.watcher!.error !== null, 10_000, "the child's refusal");
    expect(env.hub.watcher!.error).toContain("not valid JSON");
    await Bun.sleep(300);
    expect(env.hub.watcher!.running).toBe(false);
    expect(env.logs.filter(l => l.includes("restarting"))).toEqual([]);
    expect(env.logs.join("\n")).not.toContain("hunter2");
  }, 20_000);
});
