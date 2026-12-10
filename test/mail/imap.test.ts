import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ImapAccount } from "../../src/mail/service/creds";
import { ForbiddenCommand } from "../../src/mail/service/guard";
import { ImapAccountRunner, ImapSession, MailboxWatcher, SENT_BACKFILL_DAYS } from "../../src/mail/service/imap";
import type { AccountState, NewMessage } from "../../src/mail/protocol";
import { FakeImap, rfc822 } from "./fake-imap";

let server: FakeImap;
let acct: ImapAccount;
const quiet = () => {};

beforeEach(async () => {
  server = new FakeImap();
  const port = await server.listen();
  acct = { kind: "imap", id: "gmail", label: "Gmail", host: "127.0.0.1", port, user: server.user, pass: server.pass, address: server.user, mailboxes: ["INBOX"], insecure: true, name: "The owner" };
});
afterEach(async () => { await server.close(); });

async function until(cond: () => boolean, ms = 5_000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await Bun.sleep(20);
  }
}

/** Commands that could change mail if a server accepted them. */
const MUTATING = /^(UID )?(STORE|COPY|MOVE|EXPUNGE)\b|^(SELECT|CLOSE|DELETE|CREATE|RENAME|SUBSCRIBE|UNSUBSCRIBE)\b/i;
function assertReadOnly(log: string[]) {
  expect(log.filter(l => MUTATING.test(l))).toEqual([]);
  for (const l of log.filter(l => /FETCH/i.test(l))) {
    expect(l).not.toMatch(/BODY\[|BINARY\[|RFC822(?![.]SIZE)/i);
  }
}

function watch(opts: { backoffMinMs?: number } = {}) {
  const got: NewMessage[] = [];
  const states: AccountState[] = [];
  const blocked: ForbiddenCommand[] = [];
  const w = new MailboxWatcher(acct, "INBOX", { log: quiet, backoffMinMs: opts.backoffMinMs ?? 50, backoffMaxMs: 200, onBlocked: e => blocked.push(e) },
    async m => { got.push(m); }, s => states.push(s));
  return { w, got, states, blocked };
}

describe("the Sent folder (read-only, so the hub sees the owner's replies)", () => {
  function runner(over: Partial<ImapAccount> = {}) {
    const got: NewMessage[] = [];
    const added: MailboxWatcher[] = [];
    const r = new ImapAccountRunner({ ...acct, ...over }, { log: quiet, backoffMinMs: 50, backoffMaxMs: 200 }, async m => { got.push(m); }, () => {}, w => { added.push(w); w.setCursor(null); });
    return { r, got, added };
  }

  test("found by its \\Sent flag; two weeks of it on the first sync, then new sent mail; marked as sent; nothing changed", async () => {
    server.add(rfc822({ subject: "Re: Project kickoff", from: "Sam <sam@example.com>" }), { box: "Sent", internalDate: new Date(Date.now() - 2 * 86_400_000), flags: ["\\Seen"] });
    server.add(rfc822({ subject: "too old" }), { box: "Sent", internalDate: new Date(Date.now() - (SENT_BACKFILL_DAYS + 2) * 86_400_000) });
    const { r, got, added } = runner();
    r.start();
    for (const w of r.watchers) w.setCursor(null);
    await until(() => got.length === 1);
    expect(added.map(w => [w.mailbox, w.role])).toEqual([["Sent", "sent"]]);
    expect(r.sent).toBe("Sent");
    expect(got[0]).toMatchObject({ mailbox: "Sent", role: "sent", backfill: true, seen: true });
    expect(r.watches("Sent")).toBe(true);
    expect(r.watches("Trash")).toBe(false);
    await until(() => server.log.filter(l => l === "IDLE").length >= 2);
    server.add(rfc822({ subject: "Re: just sent" }), { box: "Sent", flags: ["\\Seen"] });
    await until(() => got.length === 2);
    expect(got[1]).toMatchObject({ mailbox: "Sent", role: "sent", backfill: false });
    expect(Buffer.from(got[1]!.raw!, "base64").toString()).toContain("Subject: Re: just sent");
    expect(server.log.some(l => /^EXAMINE "?Sent/.test(l))).toBe(true);
    assertReadOnly(server.log);
    await r.stop();
  });

  test("sent=none: no Sent watcher; sent=<folder> uses that folder", async () => {
    const off = runner({ sent: "none" });
    off.r.start();
    await Bun.sleep(200);
    expect(off.added).toEqual([]);
    expect(off.r.watches("Sent")).toBe(false);
    await off.r.stop();
    const named = runner({ sent: "Trash" });
    named.r.start();
    await until(() => named.added.length === 1);
    expect(named.added[0]!.mailbox).toBe("Trash");
    await named.r.stop();
  });
});

describe("IMAP watcher (fake server)", () => {
  test("first sync sends the last two days, then IDLE pushes new mail at once; nothing marked read", async () => {
    server.add(rfc822({ subject: "old" }), { internalDate: new Date(Date.now() - 5 * 86_400_000) });
    server.add(rfc822({ subject: "yesterday" }), { internalDate: new Date(Date.now() - 86_400_000) });
    const { w, got, blocked } = watch();
    w.start();
    w.setCursor(null);
    await until(() => got.length === 1);
    expect(got[0]!.backfill).toBe(true);
    expect(Buffer.from(got[0]!.raw!, "base64").toString()).toContain("Subject: yesterday");

    await until(() => server.log.includes("IDLE"));
    const uid = server.add(rfc822({ subject: "new one" }));
    await until(() => got.length === 2);
    expect(got[1]).toMatchObject({ uid, backfill: false, mailbox: "INBOX", account: "gmail" });
    expect(got[1]!.uidvalidity).toBe(server.boxes.get("INBOX")!.uidvalidity);

    await w.stop();
    expect(server.flags()).toEqual({ 1: [], 2: [], 3: [] });
    expect(server.log.some(l => l.startsWith("EXAMINE"))).toBe(true);
    assertReadOnly(server.log);
    expect(blocked).toEqual([]);
  });

  test("each delivered message says whether it was already read", async () => {
    server.add(rfc822({ subject: "read" }), { flags: ["\\Seen"], internalDate: new Date(Date.now() - 3_600_000) });
    server.add(rfc822({ subject: "unread" }), { internalDate: new Date(Date.now() - 1_800_000) });
    const { w, got } = watch();
    w.start();
    w.setCursor(null);
    await until(() => got.length === 2);
    expect(got.map(m => m.seen)).toEqual([true, false]);
    await w.stop();
    expect(server.flags()).toEqual({ 1: ["\\Seen"], 2: [] });
    assertReadOnly(server.log);
  });

  test("doesn't fetch anything until the hub says where it is", async () => {
    server.add(rfc822());
    const { w, got } = watch();
    w.start();
    await until(() => server.log.some(l => l.startsWith("EXAMINE")));
    await Bun.sleep(200);
    expect(got).toHaveLength(0);
    expect(server.log.filter(l => /FETCH|SEARCH/.test(l))).toEqual([]);
    await w.stop();
  });

  test("reconnects with backoff after the connection drops, and catches up by UID", async () => {
    const first = server.add(rfc822({ subject: "one" }));
    const { w, got, states } = watch();
    w.start();
    w.setCursor({ uidvalidity: server.boxes.get("INBOX")!.uidvalidity, uid: first });
    await until(() => w.state.state === "watching");
    expect(got).toHaveLength(0); // already seen by the hub

    server.dropAll();
    // Mail that arrives while we're away...
    const a = server.add(rfc822({ subject: "while away 1" }));
    const b = server.add(rfc822({ subject: "while away 2" }));
    await until(() => states.some(s => s.state === "backoff"));
    // ...is caught up after reconnecting, in UID order, without a backfill.
    await until(() => got.length === 2);
    expect(got.map(m => [m.uid, m.backfill])).toEqual([[a, false], [b, false]]);
    expect(states.filter(s => s.state === "watching").length).toBeGreaterThanOrEqual(2);
    // The catch-up asked only for UIDs after the cursor.
    expect(server.log.some(l => l === `UID SEARCH UID ${first + 1}:*`)).toBe(true);
    await w.stop();
    assertReadOnly(server.log);
  });

  test("a login refused is retried with growing delays, not in a tight loop", async () => {
    acct.pass = "wrong";
    const { w, states } = watch({ backoffMinMs: 100 });
    w.start();
    await until(() => states.filter(s => s.state === "backoff").length >= 2, 3_000);
    const backoffs = states.filter(s => s.state === "backoff");
    expect(backoffs[0]!.lastError).toContain("login refused");
    const delays = backoffs.map(s => s.retryAt! - s.since);
    expect(delays[1]!).toBeGreaterThan(delays[0]! * 1.3);
    await w.stop();
  });

  test("a new UIDVALIDITY means the cursor is stale: resend the recent days as backfill", async () => {
    server.add(rfc822({ subject: "a" }));
    const old = server.boxes.get("INBOX")!.uidvalidity;
    server.renumber();
    const { w, got } = watch();
    w.start();
    w.setCursor({ uidvalidity: old, uid: 99 });
    await until(() => got.length === 1);
    expect(got[0]!.backfill).toBe(true);
    expect(got[0]!.uidvalidity).not.toBe(old);
    await w.stop();
  });

  test("big messages come as their header only", async () => {
    const big = rfc822({ subject: "huge", body: "x".repeat(20_000) });
    server.add(big);
    const got: NewMessage[] = [];
    const w = new MailboxWatcher(acct, "INBOX", { log: quiet, maxInline: 5_000 }, async m => { got.push(m); }, () => {});
    w.start();
    w.setCursor(null);
    await until(() => got.length === 1);
    expect(got[0]!.truncated).toBe(true);
    const raw = Buffer.from(got[0]!.raw!, "base64").toString();
    expect(raw).toContain("Subject: huge");
    expect(raw).not.toContain("xxxx");
    expect(server.log.some(l => l.includes("BODY.PEEK[HEADER]"))).toBe(true);
    await w.stop();
    assertReadOnly(server.log);
  });
});

describe("IMAP session: fetch and drafts", () => {
  test("fetches a message's source with BODY.PEEK and leaves it unread", async () => {
    const uid = server.add(rfc822({ subject: "fetch me" }));
    const s = new ImapSession(acct, { log: quiet });
    const src = await s.fetchSource("INBOX", server.boxes.get("INBOX")!.uidvalidity, uid);
    expect(src.toString()).toContain("Subject: fetch me");
    await expect(s.fetchSource("INBOX", 1, uid)).rejects.toThrow("uidvalidity_changed");
    await expect(s.fetchSource("INBOX", server.boxes.get("INBOX")!.uidvalidity, 999)).rejects.toThrow("not_found");
    s.close();
    expect(server.flags()).toEqual({ [uid]: [] });
    assertReadOnly(server.log);
  });

  test("flags: says which messages are read and which are gone, and changes nothing", async () => {
    const a = server.add(rfc822({ subject: "read it" }), { flags: ["\\Seen"] });
    const b = server.add(rfc822({ subject: "not yet" }));
    const c = server.add(rfc822({ subject: "flagged and read" }), { flags: ["\\Flagged", "\\Seen"] });
    const s = new ImapSession(acct, { log: quiet });
    const v = server.boxes.get("INBOX")!.uidvalidity;
    expect(await s.flags("INBOX", v, [a, b, c, 999])).toEqual({ seen: [a, c], missing: [999] });
    expect(await s.flags("INBOX", v, [])).toEqual({ seen: [], missing: [] });
    await expect(s.flags("INBOX", v + 1, [a])).rejects.toThrow("uidvalidity_changed");
    s.close();
    expect(server.flags()).toEqual({ [a]: ["\\Seen"], [b]: [], [c]: ["\\Flagged", "\\Seen"] });
    expect(server.log.some(l => l.startsWith("EXAMINE"))).toBe(true);
    assertReadOnly(server.log);
  });

  test("saves a draft: APPEND to the \\Drafts folder with the \\Draft flag, From is the account", async () => {
    const s = new ImapSession(acct, { log: quiet });
    const r = await s.saveDraft({
      to: [{ name: "Prof. Hale", address: "hale@school.example" }],
      subject: "Re: Essay extension — thanks",
      text: "Friday works, thank you!\nOwner",
      inReplyTo: "<abc@school.example>",
    });
    s.close();
    expect(r.folder).toBe("Drafts");
    expect(r.uid).toBe(1);
    const box = server.boxes.get("Drafts")!;
    expect(box.messages).toHaveLength(1);
    expect([...box.messages[0]!.flags].sort()).toEqual(["\\Draft", "\\Seen"]);
    const raw = box.messages[0]!.raw.toString();
    expect(raw).toContain('From: "The owner" <sam@example.com>');
    expect(raw).toContain("To: \"Prof. Hale\" <hale@school.example>");
    expect(raw).toContain("In-Reply-To: <abc@school.example>");
    expect(raw).toContain("Subject: =?UTF-8?B?");
    expect(Buffer.from(raw.split("\r\n\r\n")[1]!.replace(/\r\n/g, ""), "base64").toString()).toBe("Friday works, thank you!\r\nOwner");
    // Nothing landed anywhere else, and only the Drafts folder was written.
    expect(server.boxes.get("INBOX")!.messages).toHaveLength(0);
    expect(server.boxes.get("Sent")!.messages).toHaveLength(0);
    expect(server.log.filter(l => l.startsWith("APPEND")).every(l => l.startsWith('APPEND "Drafts" (\\Draft \\Seen)') || l.startsWith("APPEND Drafts (\\Draft \\Seen)"))).toBe(true);
    assertReadOnly(server.log);
  });

  test("the drafts folder can be set per account", async () => {
    server.boxes.set("[Gmail]/Drafts", { name: "[Gmail]/Drafts", uidvalidity: 5, uidnext: 1, messages: [] });
    const s = new ImapSession({ ...acct, drafts: "[Gmail]/Drafts" }, { log: quiet });
    const r = await s.saveDraft({ to: [{ address: "a@b.example" }], subject: "hi", text: "x" });
    s.close();
    expect(r.folder).toBe("[Gmail]/Drafts");
    expect(server.boxes.get("[Gmail]/Drafts")!.messages).toHaveLength(1);
  });

  test("Gmail: drafts go to the folder flagged \\Drafts, else [Gmail]/Drafts", async () => {
    // Like Gmail: the drafts folder is [Gmail]/Drafts and carries the \Drafts flag.
    server.boxes.delete("Drafts");
    server.boxes.set("[Gmail]/Drafts", { name: "[Gmail]/Drafts", specialUse: "\\Drafts", uidvalidity: 5, uidnext: 1, messages: [] });
    const g = new ImapSession({ ...acct, provider: "gmail" }, { log: quiet });
    expect((await g.saveDraft({ to: [{ address: "a@b.example" }], subject: "hi", text: "x" })).folder).toBe("[Gmail]/Drafts");
    g.close();
    // Without the flag, Gmail's own name is used (a generic account would try "Drafts").
    server.boxes.get("[Gmail]/Drafts")!.specialUse = undefined;
    const h = new ImapSession({ ...acct, provider: "gmail" }, { log: quiet });
    expect((await h.saveDraft({ to: [{ address: "a@b.example" }], subject: "again", text: "x" })).folder).toBe("[Gmail]/Drafts");
    h.close();
    expect(server.boxes.get("[Gmail]/Drafts")!.messages).toHaveLength(2);
    assertReadOnly(server.log);
  });
});

describe("login check (check.ts)", () => {
  test("reports the folders on a good login and changes nothing", async () => {
    server.add(rfc822());
    const { checkImapLogin } = await import("../../src/mail/service/imap");
    expect(await checkImapLogin(acct)).toBe("login works; watching INBOX (1 messages) and Sent (sent mail); drafts go to Drafts");
    assertReadOnly(server.log);
    expect(server.log.some(l => /FETCH/i.test(l))).toBe(false);
  });

  test("a wrong password or a missing folder fails with a reason, never the password", async () => {
    const { checkImapLogin } = await import("../../src/mail/service/imap");
    const bad = await checkImapLogin({ ...acct, pass: "wrong-password-123" }).catch(e => e as Error);
    expect(bad).toBeInstanceOf(Error);
    expect(String((bad as Error).message) + JSON.stringify(bad)).not.toContain("wrong-password-123");
    await expect(checkImapLogin({ ...acct, mailboxes: ["Nope"] })).rejects.toThrow('no folder called "Nope"');
  });
});
