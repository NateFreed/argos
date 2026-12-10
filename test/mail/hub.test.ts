// End to end on one machine: fake IMAP server -> mail service (Unix socket) -> hub (parse,
// store, triage with a stand-in model, notify through the real push code) -> mail API.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../../src/app";
import { openDb, Subscriptions } from "../../src/db";
import { connectCalendar, onMailItem, registerMail, type CalendarEmail, type MailHub, type MailItem } from "../../src/mail";
import { createMailTables } from "../../src/mail/store";
import { Database } from "bun:sqlite";
import type { Account } from "../../src/mail/service/creds";
import { MailService } from "../../src/mail/service/server";
import type { Fetcher } from "../../src/push/send";
import { generateVapidKeys, loadVapid } from "../../src/push/vapid";
import { decrypt, newReceiver, type Receiver } from "../receiver";
import { FakeImap, rfc822 } from "./fake-imap";
import { fakeModel, HIGH, LOW, SECURITY, until } from "./helpers";
import { MailServiceError } from "../../src/mail/client";

const ORIGIN = "https://argos.example.ts.net";
const APPLE = "https://web.push.apple.com/QAbc-123";
const quiet = () => {};

type Env = Awaited<ReturnType<typeof setup>>;
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

async function setup(o: { second?: boolean; model?: (p: string) => unknown } = {}) {
  const imap = new FakeImap();
  await imap.listen();
  cleanups.push(() => imap.close());
  const sock = join(mkdtempSync(join(tmpdir(), "argos-mail-")), "mail.sock");
  const acct = { kind: "imap" as const, host: "127.0.0.1", port: imap.port, user: imap.user, pass: imap.pass, address: imap.user, mailboxes: ["INBOX"], insecure: true, name: "Sam" };
  const accounts: Account[] = [{ ...acct, id: "gmail", label: "Gmail" }];
  // A second account that sees the same mailbox: the same message arrives twice.
  if (o.second) accounts.push({ ...acct, id: "work", label: "Work", sent: "none" });
  const service = new MailService(accounts, {
    log: quiet, version: "test",
    imap: { backoffMinMs: 50, backoffMaxMs: 200 },
  });
  await service.listen(sock);
  await service.start();
  cleanups.push(() => service.stop());

  const db = openDb(":memory:");
  const store = new Subscriptions(db);
  const vapid = await loadVapid(await generateVapidKeys(), ORIGIN);
  const pushes: { url: string; body: Uint8Array }[] = [];
  const fetcher: Fetcher = async (url, init) => { pushes.push({ url, body: init.body }); return new Response(null, { status: 201 }); };
  const app = createApp({ store, vapid, fetcher, publicDir: join(import.meta.dir, "..", "..", "public"), boxName: "Argos", log: quiet });
  const model = fakeModel(o.model ?? (p => (p.includes("Subject: Essay extension") ? HIGH : LOW)));
  const logs: string[] = [];
  const start = () => registerMail(app, db, {
    enabled: true, socketPath: sock, allowedHosts: ["argos.example.ts.net"], log: m => logs.push(m),
    notify: { push: { store, vapid, fetcher }, every: () => {}, timeZone: "UTC" },
    triage: { url: "http://model.test/v1/chat/completions", fetch: model.fetch, key: () => "test-key" },
    seenEveryMs: false,
  });
  let hub: MailHub = start();
  cleanups.push(() => hub.stop());
  const receiver: Receiver = await newReceiver();
  store.upsert({ endpoint: APPLE, p256dh: receiver.p256dh, auth: receiver.auth, label: "iPhone", userLogin: null });

  const headers = (extra: Record<string, string> = {}) => ({ Host: "argos.example.ts.net", "Sec-Fetch-Site": "same-origin", ...extra });
  const get = (path: string, extra: Record<string, string> = {}) => app.handle(new Request(`http://127.0.0.1:11500${path}`, { headers: headers(extra) }));
  const send = (method: string, path: string, body: unknown, extra: Record<string, string> = {}) =>
    app.handle(new Request(`http://127.0.0.1:11500${path}`, {
      method, body: typeof body === "string" ? body : JSON.stringify(body),
      headers: headers({ "Content-Type": "application/json", Origin: ORIGIN, ...extra }),
    }));
  // Tests run at any hour: turn quiet hours off so pushes go out at once.
  expect((await send("PUT", "/api/settings/notifications", { quietHours: { enabled: false } })).status).toBe(200);
  await until(() => hub.client.subscribed, 5_000, "subscribe");
  // Both first syncs done (INBOX, and Sent once it's found), so mail added from here on is new, not backfill.
  await until(() => imap.log.filter(l => /SEARCH/i.test(l) && /SINCE/i.test(l)).length >= (o.second ? 3 : 2), 5_000, "first syncs");

  const restartHub = async () => {
    hub.stop();
    await Bun.sleep(50);
    hub = start();
    await until(() => hub.client.subscribed, 5_000, "re-subscribe");
  };
  const settle = async () => { await hub.client.idle(); await hub.triageIdle(); };
  const notices = async () => Promise.all(pushes.map(async p => JSON.parse(new TextDecoder().decode((await decrypt(p.body, receiver)).plaintext))));
  return { imap, service, db, app, get, send, model, pushes, notices, logs, restartHub, settle, get hub() { return hub; } };
}

async function items(env: Env) {
  return (await (await env.get("/api/mail/items")).json()).items as Record<string, unknown>[];
}

describe("mail end to end (fake IMAP, real socket, stand-in model)", () => {
  test("new mail is stored, triaged on the box, and priority mail notifies in one line; body comes on demand", async () => {
    const env = await setup();
    env.imap.add(rfc822({ subject: "Essay extension", messageId: "<hale-1@school.example>" }));
    env.imap.add(rfc822({ subject: "50% off everything", from: "Shop <deals@shop.example>", headers: ["List-Unsubscribe: <mailto:u@shop.example>"] }));
    await until(() => env.model.calls.length === 2, 5_000, "triage");
    await env.settle();

    const list = await items(env);
    expect(list.map(i => [i.subject, i.priority, (i.triage as { by: string }).by])).toEqual([
      ["50% off everything", "low", "local"],
      ["Essay extension", "high", "local"],
    ]);
    expect(list[1]).toMatchObject({ account: "gmail", needsReply: true, summary: HIGH.summary, notified: true, why: HIGH.why, modelPriority: "high", confidence: "sure", corrected: false });
    expect(list[1]!.dates).toEqual(HIGH.dates);
    expect(env.model.calls[0]!.auth).toBe("Bearer test-key");

    expect(await env.notices()).toEqual([{
      title: "Secretary", body: "Priority email from Prof. Hale about the essay extension",
      url: `/?open=mail/${list[1]!.id}`, tag: "k:mail:<hale-1@school.example>",
    }]);

    const one = await (await env.get(`/api/mail/items/${list[1]!.id}`)).json();
    expect(one.body.text).toContain("I can give you until Friday");
    expect(one.messageId).toBe("<hale-1@school.example>");
    // Fetching and reading never marked anything read on the server.
    expect(env.imap.flags()).toEqual({ 1: [], 2: [] });
    expect(env.imap.log.filter(l => /STORE|EXPUNGE|COPY|MOVE|^SELECT/.test(l))).toEqual([]);
  });

  test("the model's answer is checked: bad JSON is retried, then rules take over; mass mail is never high", async () => {
    let n = 0;
    const env = await setup({
      model: p => {
        if (p.includes("Subject: Always broken")) return "not json at all";
        if (p.includes("Subject: URGENT")) return HIGH; // the model fell for it...
        return n++ === 0 ? { ...HIGH, extra: "field" } : LOW;
      },
    });
    env.imap.add(rfc822({ subject: "Retry me" }));
    env.imap.add(rfc822({ subject: "Always broken" }));
    env.imap.add(rfc822({ subject: "URGENT act now", headers: ["List-Unsubscribe: <mailto:x@y.example>", "Precedence: bulk"] }));
    await until(() => env.model.calls.length >= 6, 5_000, "triage calls");
    await env.settle();
    const by = Object.fromEntries((await items(env)).map(i => [i.subject, [i.priority, (i.triage as { status: string }).status]]));
    expect(by["Retry me"]).toEqual(["low", "done"]);
    expect(by["Always broken"]).toEqual(["normal", "fallback"]);
    expect(by["URGENT act now"]).toEqual(["normal", "done"]); // ...but bulk mail is capped
    expect(env.pushes).toHaveLength(0);
  });

  test("the same message in two accounts is one item: two copies, one triage, one notification", async () => {
    const env = await setup({ second: true });
    env.imap.add(rfc822({ subject: "Essay extension", messageId: "<same-1@school.example>" }));
    await until(() => env.imap.log.filter(l => l.includes("BODY.PEEK[]")).length === 2, 5_000, "both copies");
    await Bun.sleep(100);
    await env.settle();
    const list = await items(env);
    expect(list).toHaveLength(1);
    expect((list[0]!.accounts as string[]).sort()).toEqual(["gmail", "work"]);
    expect(list[0]).toMatchObject({ priority: "high" });
    expect(env.model.calls).toHaveLength(1);
    expect(env.pushes).toHaveLength(1);

    // A reply is drafted in the account the message first arrived in.
    const res = await env.send("POST", "/api/mail/drafts", { itemId: list[0]!.id, text: "Thanks!" });
    expect(await res.json()).toMatchObject({ ok: true, account: list[0]!.account, folder: "Drafts" });
  });

  test("after a hub restart it resumes from its own cursor: no repeats, and mail that came meanwhile arrives", async () => {
    const env = await setup();
    env.imap.add(rfc822({ subject: "Before" }));
    await until(() => env.model.calls.length === 1);
    env.hub.stop();
    env.imap.add(rfc822({ subject: "While the hub was down" }));
    await Bun.sleep(100);
    await env.restartHub();
    await until(() => env.model.calls.length === 2);
    await env.settle();
    expect((await items(env)).map(i => i.subject)).toEqual(["While the hub was down", "Before"]);
  });

  test("saving a reply draft: To, Subject and In-Reply-To come from the message; it goes to Drafts, never sent", async () => {
    const env = await setup();
    env.imap.add(rfc822({ subject: "Essay extension", messageId: "<hale-2@school.example>" }));
    await until(() => env.model.calls.length === 1);
    await env.settle();
    const [item] = await items(env);
    const res = await env.send("POST", "/api/mail/drafts", { itemId: item!.id, text: "Friday works. Thank you!" }, { "Tailscale-User-Login": "sam@example.com" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, account: "gmail", folder: "Drafts" });
    const draft = env.imap.boxes.get("Drafts")!.messages[0]!;
    const raw = draft.raw.toString();
    expect(raw).toContain("To: \"Prof. Hale\" <hale@school.example>");
    expect(raw).toContain("Subject: Re: Essay extension");
    expect(raw).toContain("In-Reply-To: <hale-2@school.example>");
    expect(raw).toContain('From: "Sam" <sam@example.com>');
    expect([...draft.flags]).toContain("\\Draft");
    expect(env.imap.boxes.get("Sent")!.messages).toHaveLength(0);
    const row = env.db.query("SELECT saved_by, account, folder FROM mail_drafts").get();
    expect(row).toEqual({ saved_by: "sam@example.com", account: "gmail", folder: "Drafts" });

    expect((await env.send("POST", "/api/mail/drafts", { itemId: item!.id })).status).toBe(400);
    expect((await env.send("POST", "/api/mail/drafts", { account: "nope", text: "x", to: ["a@b.example"] })).status).toBe(400);
  });

  test("onMailItem gets each parsed new message, with its text/calendar parts", async () => {
    const env = await setup();
    const seen: MailItem[] = [];
    cleanups.push(onMailItem(m => { seen.push(m); }));
    const invite = [
      "From: Dean's Office <dean@school.example>", "To: sam@example.com", "Subject: Advising meeting",
      "Message-ID: <invite-1@school.example>", `Date: ${new Date().toUTCString()}`, "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="b1"', "", "--b1", "Content-Type: text/plain; charset=utf-8", "",
      "You're invited to advising.", "--b1", 'Content-Type: text/calendar; charset=utf-8; method=REQUEST', "",
      "BEGIN:VCALENDAR", "METHOD:REQUEST", "BEGIN:VEVENT", "UID:abc-123", "DTSTART:20261210T150000Z", "DTEND:20261210T153000Z",
      "SUMMARY:Advising", "END:VEVENT", "END:VCALENDAR", "--b1--", "",
    ].join("\r\n");
    env.imap.add(invite);
    await until(() => seen.length === 1);
    const m = seen[0]!;
    expect(m).toMatchObject({ account: "gmail", mailbox: "INBOX", subject: "Advising meeting", messageId: "<invite-1@school.example>", update: false, backfill: false });
    expect(m.text).toContain("invited to advising");
    expect(m.calendar).toHaveLength(1);
    expect(m.calendar[0]!.method).toBe("REQUEST");
    expect(m.calendar[0]!.content).toContain("SUMMARY:Advising");
    expect(m.headers.some(h => h.key === "message-id")).toBe(true);
    expect((await items(env))[0]!.hasCalendar).toBe(true);
  });

  test("attachments download as files on a sandboxed response; HTML can't run on the app's origin", async () => {
    const env = await setup();
    const msg = [
      "From: a@b.example", "To: sam@example.com", "Subject: With file", "Message-ID: <att-1@b.example>", `Date: ${new Date().toUTCString()}`,
      "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="b2"', "", "--b2", "Content-Type: text/plain", "", "see attached",
      "--b2", 'Content-Type: text/html; name="evil.html"', 'Content-Disposition: attachment; filename="evil.html"', "",
      "<script>alert(1)</script>", "--b2--", "",
    ].join("\r\n");
    env.imap.add(msg);
    await until(() => env.model.calls.length === 1);
    await env.settle();
    const [item] = await items(env);
    const res = await env.get(`/api/mail/items/${item!.id}/attachments/0`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-disposition")).toStartWith("attachment;");
    expect(res.headers.get("content-security-policy")).toContain("sandbox");
    expect(await res.text()).toContain("<script>");
    expect((await env.get(`/api/mail/items/${item!.id}/attachments/5`)).status).toBe(404);
  });

  test("search, filters and paging", async () => {
    const env = await setup();
    env.imap.add(rfc822({ subject: "Essay extension" }));
    env.imap.add(rfc822({ subject: "Lab report feedback", from: "TA Kim <kim@school.example>", body: "Nice work on the titration." }));
    env.imap.add(rfc822({ subject: "Weekend plans", from: "Mom <mom@family.example>", body: "Dinner on Sunday?" }));
    await until(() => env.model.calls.length === 3);
    await env.settle();
    const q = async (qs: string) => ((await (await env.get(`/api/mail/items?${qs}`)).json()).items as { subject: string }[]).map(i => i.subject);
    expect(await q("q=essay")).toEqual(["Essay extension"]);
    expect(await q("q=kim")).toEqual(["Lab report feedback"]);
    expect(await q("q=lab%20feed")).toEqual(["Lab report feedback"]);
    expect(await q("q=%22)%20OR%20*")).toEqual([]); // FTS syntax can't be injected
    expect(await q("priority=high")).toEqual(["Essay extension"]);
    expect(await q("limit=2")).toEqual(["Weekend plans", "Lab report feedback"]);
    const first = await (await env.get("/api/mail/items?limit=2")).json();
    expect(await q(`before=${first.next}`)).toEqual(["Essay extension"]);
    expect((await env.get("/api/mail/items?priority=urgent")).status).toBe(400);
    const accts = await (await env.get("/api/mail/accounts")).json();
    expect(accts).toMatchObject({ connected: true, accounts: [{ id: "gmail", kind: "imap", label: "Gmail", address: "sam@example.com", state: "watching" }] });
    expect(JSON.stringify(accts)).not.toContain("app-password");
  });

  test("with the mail service down: the list still works, a body says why it's missing, drafts answer 503", async () => {
    const env = await setup();
    env.imap.add(rfc822({ subject: "Essay extension" }));
    await until(() => env.model.calls.length === 1);
    await env.settle();
    await env.service.stop();
    env.hub.client.stop();
    const [item] = await items(env);
    const one = await (await env.get(`/api/mail/items/${item!.id}`)).json();
    expect(one.body).toBeNull();
    expect(one.bodyError).toBe("mail_service_unavailable");
    expect((await env.send("POST", "/api/mail/drafts", { itemId: item!.id, text: "x" })).status).toBe(503);
  });
});

describe("lean toward telling: corrections, order, nothing hidden", () => {
  test("The owner's correction is stored with its context and becomes the priority; a re-triage doesn't undo it", async () => {
    const env = await setup();
    env.imap.add(rfc822({ subject: "Essay extension", messageId: "<fb-1@school.example>" }));
    await until(() => env.model.calls.length === 1);
    await env.settle();
    const [item] = await items(env);
    const res = await env.send("POST", `/api/mail/items/${item!.id}/feedback`, { priority: "low", note: "this prof\u0000 always says that" }, { "Tailscale-User-Login": "sam@example.com" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ priority: "low", modelPriority: "high", corrected: true, why: HIGH.why });
    const fb = env.db.query("SELECT * FROM mail_feedback").all() as Record<string, unknown>[];
    expect(fb).toHaveLength(1);
    expect(fb[0]).toMatchObject({ item_id: item!.id, message_id: "<fb-1@school.example>", from_name: "Prof. Hale", from_addr: "hale@school.example",
      subject: "Essay extension", category: "school", bulk: 0, automated: 0, model_priority: "high", confidence: "sure", priority_was: "high",
      priority_should: "low", why_was: HIGH.why, note: "this prof always says that", given_by: "sam@example.com" });
    // The model looking at it again leaves the owner's call.
    env.db.exec(`UPDATE mail_items SET triage_status = 'pending' WHERE id = ${item!.id}`);
    await env.restartHub(); // picks up pending items
    await until(() => env.model.calls.length === 2);
    await env.settle();
    expect(env.db.query(`SELECT triage_status FROM mail_items WHERE id = ${item!.id}`).get()).toEqual({ triage_status: "done" });
    expect((await items(env)).find(i => i.id === item!.id)!.priority).toBe("low");

    expect((await env.send("POST", `/api/mail/items/${item!.id}/feedback`, { priority: "urgent" })).status).toBe(400);
    expect((await env.send("POST", `/api/mail/items/${item!.id}/feedback`, { priority: "low", note: 5 })).status).toBe(400);
    expect((await env.send("POST", "/api/mail/items/9999/feedback", { priority: "low" })).status).toBe(404);
    expect((await env.send("POST", `/api/mail/items/${item!.id}/feedback`, { priority: "low" }, { Origin: "https://evil.example" })).status).toBe(403);
  });

  test("order=priority lists high, then normal, then low, and leaves nothing out", async () => {
    const env = await setup({ model: p => (p.includes("Subject: Essay") ? HIGH : p.includes("Subject: Sale") ? LOW : { ...LOW, priority: "normal", informational_only: false } ) });
    env.imap.add(rfc822({ subject: "Sale one", from: "Shop <deals@shop.example>", headers: ["List-Unsubscribe: <mailto:u@shop.example>"] }));
    env.imap.add(rfc822({ subject: "Essay extension" }));
    env.imap.add(rfc822({ subject: "Lunch on Sunday", from: "Mom <mom@family.example>" }));
    env.imap.add(rfc822({ subject: "Sale two", from: "Shop <deals@shop.example>", headers: ["List-Unsubscribe: <mailto:u@shop.example>"] }));
    await until(() => env.model.calls.length === 4);
    await env.settle();
    const page = async (qs: string) => (await (await env.get(`/api/mail/items?${qs}`)).json()) as { items: { subject: string; priority: string }[]; nextOffset: number | null };
    const all = await page("order=priority");
    expect(all.items.map(i => [i.priority, i.subject])).toEqual([["high", "Essay extension"], ["normal", "Lunch on Sunday"], ["low", "Sale two"], ["low", "Sale one"]]);
    const first = await page("order=priority&limit=3");
    expect(first.nextOffset).toBe(3);
    expect((await page("order=priority&offset=3")).items.map(i => i.subject)).toEqual(["Sale one"]);
    expect((await items(env))).toHaveLength(4); // the default view has them all too
    expect((await env.get("/api/mail/items?order=sideways")).status).toBe(400);
  });

  test("an unsure model rounds up, and the reason is kept", async () => {
    const env = await setup({ model: () => ({ ...LOW, priority: "normal", confidence: "unsure", could_also_be: "high", why: "Might be about a deadline." }) });
    env.imap.add(rfc822({ subject: "Quick question", messageId: "<unsure-1@school.example>" }));
    await until(() => env.model.calls.length === 1);
    await env.settle();
    const [item] = await items(env);
    expect(item).toMatchObject({ priority: "high", modelPriority: "normal", confidence: "unsure", notified: true });
    expect(item!.why).toBe("Might be about a deadline.; rounded up from normal: not sure it wasn't high");
  });

  test("tables made before these columns existed get them", () => {
    const db = new Database(":memory:");
    db.exec(`CREATE TABLE mail_items (id INTEGER PRIMARY KEY, message_id TEXT NOT NULL UNIQUE, account TEXT NOT NULL, thread_key TEXT NOT NULL,
      triage_status TEXT NOT NULL DEFAULT 'pending', received_at INTEGER NOT NULL, created_at INTEGER NOT NULL)`);
    createMailTables(db);
    const cols = (db.query("PRAGMA table_info(mail_items)").all() as { name: string }[]).map(c => c.name);
    expect(cols).toEqual(expect.arrayContaining(["automated", "model_priority", "confidence", "why", "corrected_at"]));
    createMailTables(db); // and again is fine
  });
});

describe("the calendar hook (connectCalendar)", () => {
  test("each new message goes to the calendar", async () => {
    const env = await setup();
    const extracted: CalendarEmail[] = [];
    const logs: string[] = [];
    cleanups.push(connectCalendar({
      extractFromEmail: async m => { extracted.push(m); },
    }, m => logs.push(m)));
    env.imap.add(rfc822({ subject: "Essay extension", messageId: "<cal-1@school.example>" }));
    env.imap.add(rfc822({ subject: "Class moved to Room 204", from: "Prof. Hale <hale@school.example>" }));
    await until(() => extracted.length === 2);
    expect(extracted[0]).toMatchObject({ messageId: "<cal-1@school.example>", from: '"Prof. Hale" <hale@school.example>', subject: "Essay extension" });
    expect(typeof extracted[0]!.date).toBe("number");
    expect(extracted[0]!.text).toContain("until Friday");
  });

  test("a failing calendar doesn't hold up or break the mail", async () => {
    const env = await setup();
    const logs: string[] = [];
    cleanups.push(connectCalendar({
      extractFromEmail: async () => { throw new Error("calendar exploded"); },
    }, m => logs.push(m)));
    env.imap.add(rfc822({ subject: "Essay extension" }));
    await until(() => env.model.calls.length === 1);
    await env.settle();
    expect(await items(env)).toHaveLength(1);
    await until(() => logs.join().includes("calendar exploded"));
  });
});

describe("access checks on the new routes (same as step 1, plus a host check)", () => {
  test("reads: cross-site and foreign Host are refused; same-origin, the box itself and the tailnet name are fine", async () => {
    const env = await setup();
    expect((await env.get("/api/mail/items")).status).toBe(200);
    expect((await env.app.handle(new Request("http://127.0.0.1:11500/api/mail/items"))).status).toBe(200); // curl on the box
    expect((await env.get("/api/mail/items", { "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    expect((await env.get("/api/mail/items", { "Sec-Fetch-Site": "same-site" })).status).toBe(403);
    expect((await env.get("/api/mail/items", { Host: "evil.example:11500" })).status).toBe(403); // DNS rebinding
    expect((await env.get("/api/settings/notifications", { Host: "evil.example" })).status).toBe(403);
    expect((await env.get("/api/mail/items", { Host: "localhost:11500" })).status).toBe(200);
  });

  test("writes: same-origin JSON only, size-capped", async () => {
    const env = await setup();
    const put = (extra: Record<string, string>, body: unknown = { quietHours: { enabled: false } }) => env.send("PUT", "/api/settings/notifications", body, extra);
    expect((await put({})).status).toBe(200);
    expect((await put({ Origin: "https://evil.example" })).status).toBe(403);
    expect((await put({ "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    expect((await put({ "Content-Type": "text/plain" })).status).toBe(415);
    expect((await env.send("PUT", "/api/settings/notifications", "{nope")).status).toBe(400);
    expect((await env.send("POST", "/api/mail/drafts", { text: "x".repeat(70_000) })).status).toBe(413);
    expect((await env.send("DELETE", "/api/mail/items", {})).status).toBe(405);
    // Step 1's routes are untouched.
    expect((await env.get("/api/health")).status).toBe(200);
    expect((await env.get("/api/push/key")).status).toBe(200);
  });
});

describe("read state from the mailboxes", () => {
  const answers = (p: string) => (p.includes("Subject: Your login code") ? SECURITY : p.includes("Subject: Essay extension") ? HIGH : LOW);
  const bySubject = async (env: Env) => Object.fromEntries((await items(env)).map(i => [String(i.subject).split(" ").slice(0, 2).join(" "), i]));
  const setFlag = (env: Env, uid: number, on: boolean) => {
    const m = env.imap.boxes.get("INBOX")!.messages.find(x => x.uid === uid)!;
    if (on) m.flags.add("\\Seen"); else m.flags.delete("\\Seen");
  };

  test("a login code opened in Mail is done on its own; other read mail isn't; unread again undoes it; the hub changes no flag", async () => {
    const env = await setup({ model: answers });
    const code = env.imap.add(rfc822({ subject: "Your login code 123456", messageId: "<code-1@bank.example>" }));
    const essay = env.imap.add(rfc822({ subject: "Essay extension", messageId: "<hale-2@school.example>" }));
    const sale = env.imap.add(rfc822({ subject: "Big sale", messageId: "<sale-1@shop.example>" }));
    await until(() => env.model.calls.length === 3, 5_000, "triage");
    await env.settle();
    let m = await bySubject(env);
    expect(m["Your login"]).toMatchObject({ category: "security", read: false, inInbox: true, doneAt: null, doneBy: null });

    // The owner reads the code and the essay mail in Mail, and archives the sale.
    setFlag(env, code, true);
    setFlag(env, essay, true);
    const box = env.imap.boxes.get("INBOX")!;
    box.messages = box.messages.filter(x => x.uid !== sale);
    expect(await env.hub.refreshSeen()).toEqual({ checked: 3, changed: 3 });
    m = await bySubject(env);
    expect(m["Your login"]).toMatchObject({ read: true, doneBy: "read" });
    expect(typeof m["Your login"]!.doneAt).toBe("number");
    expect(m["Essay extension"]).toMatchObject({ read: true, inInbox: true, doneAt: null }); // reading isn't replying
    expect(m["Big sale"]).toMatchObject({ read: null, inInbox: false, doneAt: null });
    expect(await env.hub.refreshSeen()).toEqual({ checked: 3, changed: 0 });

    // Marked unread again in Mail: back on the list.
    setFlag(env, code, false);
    await env.hub.refreshSeen();
    expect((await bySubject(env))["Your login"]).toMatchObject({ read: false, doneAt: null, doneBy: null });

    // Done and undo from the app, kept on the hub.
    const essayId = m["Essay extension"]!.id;
    expect(await (await env.send("POST", `/api/mail/items/${essayId}/done`, {})).json()).toMatchObject({ doneBy: "owner" });
    expect(await (await env.send("POST", `/api/mail/items/${essayId}/undone`, {})).json()).toMatchObject({ doneAt: null, doneBy: null });
    expect((await env.send("POST", "/api/mail/items/99999/done", {})).status).toBe(404);

    // A read security notice the owner un-Dones stays on their list.
    setFlag(env, code, true);
    await env.hub.refreshSeen();
    const codeId = m["Your login"]!.id;
    expect((await bySubject(env))["Your login"]).toMatchObject({ doneBy: "read" });
    await env.send("POST", `/api/mail/items/${codeId}/undone`, {});
    await env.hub.refreshSeen();
    expect((await bySubject(env))["Your login"]).toMatchObject({ read: true, doneAt: null });

    // Looking never changed anything on the server.
    expect(env.imap.log.filter(l => /STORE|EXPUNGE|COPY|MOVE|^SELECT/.test(l))).toEqual([]);
    expect(env.imap.flags()).toEqual({ [code]: ["\\Seen"], [essay]: ["\\Seen"] });
  });

  test("a login code already read when it arrives comes in done, and nothing pings", async () => {
    const env = await setup({ model: answers });
    env.imap.add(rfc822({ subject: "Your login code 999999", messageId: "<code-2@bank.example>" }), { flags: ["\\Seen"] });
    await until(() => env.model.calls.length === 1, 5_000, "triage");
    await env.settle();
    expect((await items(env))[0]).toMatchObject({ read: true, doneBy: "read", notified: false });
    expect(env.pushes).toHaveLength(0);
  });

  test("a mail service from before read state: the hub says so once and carries on", async () => {
    const env = await setup({ model: answers });
    env.imap.add(rfc822({ subject: "Essay extension", messageId: "<hale-3@school.example>" }));
    await until(() => env.model.calls.length === 1, 5_000, "triage");
    await env.settle();
    let calls = 0;
    env.hub.client.flags = async () => { calls++; throw new MailServiceError("unknown_op"); };
    expect(await env.hub.refreshSeen()).toEqual({ checked: 0, changed: 0 });
    expect(await env.hub.refreshSeen()).toEqual({ checked: 0, changed: 0 });
    expect(calls).toBe(1);
    expect(env.logs.filter(l => l.includes("can't report read state"))).toHaveLength(1);
  });
});

describe("sent mail: what the owner wrote, and the mail they have answered", () => {
  const answers = (p: string) => (p.includes("Subject: Essay extension") ? HIGH : LOW);
  const reply = (o: { to?: string; inReplyTo: string; references?: string; subject?: string; messageId?: string; date?: Date }) => rfc822({
    from: "Sam <sam@example.com>", to: o.to ?? "Prof. Hale <hale@school.example>", subject: o.subject ?? "Re: Essay extension",
    messageId: o.messageId, body: "Friday works, thank you!", headers: [`In-Reply-To: ${o.inReplyTo}`, `References: ${o.references ?? o.inReplyTo}`], ...(o.date ? { date: o.date } : {}),
  });

  test("his reply in Sent marks that email replied; sent mail is never triaged, pinged or listed as new; a later message in the thread stays open", async () => {
    const env = await setup({ model: answers });
    env.imap.add(rfc822({ subject: "Essay extension", messageId: "<hale-9@school.example>" }));
    await until(() => env.model.calls.length === 1, 5_000, "triage");
    await env.settle();
    expect((await items(env))[0]).toMatchObject({ subject: "Essay extension", needsReply: true, doneAt: null });
    const pushesBefore = env.pushes.length;

    env.imap.add(reply({ inReplyTo: "<hale-9@school.example>", messageId: "<sam-1@example.com>" }), { box: "Sent", flags: ["\\Seen"] });
    await until(() => (env.db.query("SELECT count(*) AS n FROM mail_items WHERE sent = 1").get() as { n: number }).n === 1, 5_000, "sent copy");
    await env.settle();
    let inbox = await items(env);
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({ subject: "Essay extension", doneBy: "replied", sent: false });
    expect(typeof inbox[0]!.doneAt).toBe("number");
    const sent = (await (await env.get("/api/mail/items?folder=sent")).json()).items;
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ subject: "Re: Essay extension", sent: true, needsReply: false, category: "sent", notified: false, to: [{ name: "Prof. Hale", address: "hale@school.example" }] });
    expect((await (await env.get("/api/mail/items?folder=all")).json()).items).toHaveLength(2);
    expect((await env.get("/api/mail/items?folder=trash")).status).toBe(400);
    expect(env.model.calls).toHaveLength(1); // the owner's own mail isn't triaged
    expect(env.pushes).toHaveLength(pushesBefore);
    // The agents can read what he sent.
    const body = await (await env.get(`/api/mail/items/${sent[0].id}`)).json();
    expect(body.body.text).toContain("Friday works");

    // Prof. Hale writes again in the thread: that one is new and open.
    env.imap.add(rfc822({ subject: "Re: Essay extension", messageId: "<hale-10@school.example>", body: "Great, see you Friday.", headers: ["In-Reply-To: <sam-1@example.com>", "References: <hale-9@school.example> <sam-1@example.com>"] }));
    await until(() => env.model.calls.length === 2, 5_000, "triage 2");
    await env.settle();
    inbox = await items(env);
    expect(inbox.map(i => [i.subject, i.doneBy])).toEqual([["Re: Essay extension", null], ["Essay extension", "replied"]]);
    expect(env.imap.log.filter(l => /STORE|EXPUNGE|COPY|MOVE|^SELECT/.test(l))).toEqual([]);
  });

  test("his reply may arrive before the mail it answers; Done he undid stays undone", async () => {
    const env = await setup({ model: answers });
    const raw = (s: string) => Buffer.from(s).toString("base64");
    const deliver = (o: { mailbox: string; uid: number; body: string; at: number; role?: "sent" }) => env.hub.ingest({
      type: "message", account: "gmail", mailbox: o.mailbox, uidvalidity: 7, uid: o.uid, receivedAt: o.at, size: o.body.length, backfill: true, seen: true,
      raw: raw(o.body), ...(o.role ? { role: o.role } : {}),
    });
    const t = Date.now();
    await deliver({ mailbox: "Sent", uid: 1, at: t - 3_600_000, role: "sent", body: reply({ inReplyTo: "<ab-1@partner.example>", subject: "Re: Project kickoff", to: "A B <ab@partner.example>", messageId: "<sam-2@example.com>" }) });
    await deliver({ mailbox: "INBOX", uid: 1, at: t - 7_200_000, body: rfc822({ from: "A B <ab@partner.example>", subject: "Project kickoff", messageId: "<ab-1@partner.example>" }) });
    await deliver({ mailbox: "INBOX", uid: 2, at: t - 1_800_000, body: rfc822({ from: "A B <ab@partner.example>", subject: "Re: Project kickoff", messageId: "<ab-2@partner.example>", headers: ["In-Reply-To: <sam-2@example.com>", "References: <ab-1@partner.example> <sam-2@example.com>"] }) });
    await env.settle();
    const bySubject = Object.fromEntries((await items(env)).map(i => [i.subject, i]));
    expect(bySubject["Project kickoff"]).toMatchObject({ doneBy: "replied" });
    expect(bySubject["Re: Project kickoff"]).toMatchObject({ doneAt: null });

    // The owner un-Dones the replied one: a later copy or reply doesn't close it again.
    const id = bySubject["Project kickoff"]!.id;
    await env.send("POST", `/api/mail/items/${id}/undone`, {});
    await deliver({ mailbox: "Sent", uid: 2, at: t - 60_000, role: "sent", body: reply({ inReplyTo: "<ab-2@partner.example>", references: "<ab-1@partner.example> <sam-2@example.com> <ab-2@partner.example>", subject: "Re: Project kickoff", to: "A B <ab@partner.example>", messageId: "<sam-3@example.com>" }) });
    const after = Object.fromEntries((await items(env)).map(i => [i.subject, i]));
    expect(after["Project kickoff"]).toMatchObject({ doneAt: null, doneBy: null });
    expect(after["Re: Project kickoff"]).toMatchObject({ doneBy: "replied" });
  });

  test("a reply without thread headers still closes the mail (same subject to the sender), and checks off its reply task", async () => {
    const env = await setup({ model: answers });
    env.db.exec(`CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY, title TEXT, status TEXT DEFAULT 'open', source TEXT, source_ref TEXT, done_at INTEGER, updated_at INTEGER);
      CREATE TABLE IF NOT EXISTS tasks_history (id INTEGER PRIMARY KEY, task_id INTEGER, action TEXT, before_json TEXT, at INTEGER);`);
    const task = (title: string, source: string, ref: string | null) => (env.db.query("INSERT INTO tasks (title, source, source_ref) VALUES ($t, $s, $r) RETURNING id").get({ t: title, s: source, r: ref }) as { id: number }).id;
    const raw = (s: string) => Buffer.from(s).toString("base64");
    const deliver = (o: { mailbox: string; uid: number; body: string; at: number; role?: "sent" }) => env.hub.ingest({
      type: "message", account: "gmail", mailbox: o.mailbox, uidvalidity: 7, uid: o.uid, receivedAt: o.at, size: o.body.length, backfill: true, seen: true,
      raw: raw(o.body), ...(o.role ? { role: o.role } : {}),
    });
    const t = Date.now();
    await deliver({ mailbox: "INBOX", uid: 1, at: t - 3_600_000, body: rfc822({ from: "Jordan Reyes <jreyes@mail.example>", subject: "Garden bench", messageId: "<cm-1@mail.example>" }) });
    await deliver({ mailbox: "INBOX", uid: 2, at: t - 3_500_000, body: rfc822({ from: "Dana Lee <dana@example.org>", subject: "Lunch?", messageId: "<dl-1@example.org>" }) });
    await env.settle();
    const linked = task("Answer Jordan's Venmo question", "mail", "mail:1");
    const named = task("Reply to Jordan about the garden bench", "agent", null);
    const other = task("Reply to Dana", "agent", null);
    const unrelated = task("Paint the shelf", "owner", null);
    // A fresh message to him, not a reply: no In-Reply-To, no References.
    await deliver({ mailbox: "Sent", uid: 1, at: t - 600_000, role: "sent", body: rfc822({ from: "Sam <sam@example.com>", to: "Jordan Reyes <jreyes@mail.example>", subject: "Garden bench", messageId: "<sam-9@example.com>", body: "My Venmo is @sam-example" }) });
    await env.settle();
    const by = Object.fromEntries((await items(env)).map(i => [i.subject, i]));
    expect(by["Garden bench"]).toMatchObject({ doneBy: "replied" });
    expect(by["Lunch?"]).toMatchObject({ doneAt: null });
    const state = (id: number) => (env.db.query("SELECT status FROM tasks WHERE id = $id").get({ id }) as { status: string }).status;
    expect([linked, named, other, unrelated].map(state)).toEqual(["done", "done", "open", "open"]);
    expect(env.db.query("SELECT count(*) AS n FROM tasks_history").get()).toEqual({ n: 2 });
  });
});
