import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { openDb, Subscriptions } from "../../src/db";
import { Router } from "../../src/mail/http";
import { interval } from "../../src/notify/every";
import { flushHeld, getSettings, initNotify, notify, notifyRoutes, resetNotifyForTests, updateSettings } from "../../src/notify";
import { inQuietHours, quietHoursEnd } from "../../src/notify/quiet";
import type { Fetcher } from "../../src/push/send";
import { generateVapidKeys, loadVapid } from "../../src/push/vapid";
import { decrypt, newReceiver, type Receiver } from "../receiver";

const ORIGIN = "https://argos.example.ts.net";
// 2026-12-08 is a Tuesday; Chicago is UTC-6 in December.
const at = (hhmm: string, day = 8) => Date.parse(`2026-12-${String(day).padStart(2, "0")}T${hhmm}:00-06:00`);

let db: Database;
let now = at("12:00");
let pushes: { url: string; body: Uint8Array; urgency: string | null }[];
let receiver: Receiver;
let status = 201;

beforeEach(async () => {
  resetNotifyForTests();
  db = openDb(":memory:");
  const store = new Subscriptions(db);
  receiver = await newReceiver();
  store.upsert({ endpoint: "https://web.push.apple.com/QAbc", p256dh: receiver.p256dh, auth: receiver.auth, label: "iPhone", userLogin: null });
  pushes = [];
  status = 201;
  now = at("12:00");
  const fetcher: Fetcher = async (url, init) => {
    pushes.push({ url, body: init.body, urgency: new Headers(init.headers).get("urgency") });
    return new Response(null, { status });
  };
  initNotify(db, { push: { store, vapid: await loadVapid(await generateVapidKeys(), ORIGIN), fetcher }, now: () => now, log: () => {}, every: () => {}, timeZone: "America/Chicago" });
});
afterEach(() => resetNotifyForTests());

const sent = async () => Promise.all(pushes.map(async p => JSON.parse(new TextDecoder().decode((await decrypt(p.body, receiver)).plaintext))));
const log = () => db.query("SELECT kind, status, title, body, url FROM notify_log ORDER BY id").all() as Record<string, unknown>[];
const mail = (extra: Partial<Parameters<typeof notify>[0]> = {}) =>
  notify({ sector: "secretary", kind: "priority-email", title: "Secretary", body: "Priority email from Prof. Hale about the essay extension", url: "/?open=mail/1", dedupeKey: "mail:<1@x>", ...extra });

describe("notify()", () => {
  test("sends through Web Push: one line, the app's url, urgency high for priority mail", async () => {
    await mail();
    expect(await sent()).toEqual([{ title: "Secretary", body: "Priority email from Prof. Hale about the essay extension", url: "/?open=mail/1", tag: "k:mail:<1@x>" }]);
    expect(pushes[0]!.urgency).toBe("high");
    expect(log()).toEqual([{ kind: "priority-email", status: "sent", title: "Secretary", body: "Priority email from Prof. Hale about the essay extension", url: "/?open=mail/1" }]);
    await notify({ sector: "builder", kind: "job-finished", title: "Builder", body: "The site build finished" });
    expect(pushes[1]!.urgency).toBe("normal");
  });

  test("the same dedupeKey goes out once; without a key, identical text is dropped for 10 minutes", async () => {
    await mail();
    await mail({ body: "different words, same key" });
    expect(pushes).toHaveLength(1);
    const job = { sector: "builder", kind: "job-finished", title: "Builder", body: "Build done" } as const;
    await notify(job);
    await notify(job);
    expect(pushes).toHaveLength(2);
    now += 11 * 60_000;
    await notify(job);
    expect(pushes).toHaveLength(3);
    // Two calls at the same moment with one key: still one.
    await Promise.all([mail({ dedupeKey: "race" }), mail({ dedupeKey: "race" })]);
    expect(pushes).toHaveLength(4);
  });

  test("a sector or kind switched off is logged, not sent", async () => {
    updateSettings({ sectors: { builder: false }, kinds: { "brief-ready": false } });
    await notify({ sector: "builder", kind: "job-finished", title: "Builder", body: "x" });
    await notify({ sector: "secretary", kind: "brief-ready", title: "Secretary", body: "Your morning brief is ready" });
    await mail();
    expect(log().map(r => r.status)).toEqual(["off", "off", "sent"]);
    expect(pushes).toHaveLength(1);
  });

  test("quiet hours hold notifications and send them when they end; urgent kinds come through", async () => {
    now = at("23:30");
    await mail();
    await notify({ sector: "study", kind: "deadline", title: "Study", body: "Essay due tomorrow at 9 am", dedupeKey: "deadline:essay" });
    expect(pushes).toHaveLength(0);
    expect(log().map(r => r.status)).toEqual(["held", "held"]);
    const held = db.query("SELECT deliver_after FROM notify_log WHERE id = 1").get() as { deliver_after: number };
    expect(held.deliver_after).toBe(at("07:00", 9));

    updateSettings({ urgent: { deadline: true } });
    await flushHeld(); // the deadline is urgent now; the email waits
    expect((await sent()).map(n => n.body)).toEqual(["Essay due tomorrow at 9 am"]);

    now = at("06:59", 9);
    await flushHeld();
    expect(pushes).toHaveLength(1);
    now = at("07:00", 9);
    await flushHeld();
    expect((await sent()).map(n => n.body)).toEqual(["Essay due tomorrow at 9 am", "Priority email from Prof. Hale about the essay extension"]);
    expect(log().map(r => r.status)).toEqual(["sent", "sent"]);
    await flushHeld();
    expect(pushes).toHaveLength(2);
  });

  test("held notifications for a kind switched off meanwhile are dropped", async () => {
    now = at("02:00");
    await mail();
    updateSettings({ kinds: { "priority-email": false } });
    now = at("08:00");
    await flushHeld();
    expect(pushes).toHaveLength(0);
    expect(log()[0]!.status).toBe("off");
  });

  test("text is one clean line; url must be a path on the app", async () => {
    await notify({ sector: "secretary", kind: "agent-waiting", title: "Secre\ntary‮", body: "line one\r\nline two " + "x".repeat(300), url: "https://evil.example/" });
    await notify({ sector: "secretary", kind: "agent-waiting", title: "T", body: "b", url: "//evil.example/x" });
    const [a, b] = await sent();
    expect(a.title).toBe("Secre tary");
    expect(a.body).toStartWith("line one line two x");
    expect(a.body.length).toBeLessThanOrEqual(200);
    expect(a.url).toBe("/");
    expect(b.url).toBe("/");
  });

  test("a bad call throws; a failed send doesn't", async () => {
    await expect(notify({ sector: "nope" as never, kind: "deadline", title: "t", body: "b" })).rejects.toThrow("unknown sector");
    await expect(notify({ sector: "study", kind: "nope" as never, title: "t", body: "b" })).rejects.toThrow("unknown kind");
    status = 500;
    await mail();
    expect(log().map(r => r.status)).toEqual(["failed"]);
    db.exec("DELETE FROM push_subscriptions");
    await mail({ dedupeKey: "other" });
    expect(log().map(r => r.status)).toEqual(["failed", "no_devices"]);
  });

  test("before registerMail it says so instead of failing silently", async () => {
    resetNotifyForTests();
    await expect(mail()).rejects.toThrow("notify_not_ready");
  });
});

describe("GET/PUT /api/settings/notifications", () => {
  const router = () => {
    const r = new Router([], () => {});
    notifyRoutes(r);
    return r;
  };
  const put = (r: Router, body: unknown) => r.handle(new Request("http://127.0.0.1:11500/api/settings/notifications", {
    method: "PUT", body: JSON.stringify(body), headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:11500", Host: "127.0.0.1:11500" },
  }));

  test("reads the defaults: everything on, quiet 22:00-07:00, nothing urgent", async () => {
    const res = await router().handle(new Request("http://127.0.0.1:11500/api/settings/notifications"));
    const v = await res!.json();
    expect(v.settings).toEqual({
      sectors: { secretary: true, study: true, builder: true },
      kinds: { "priority-email": true, deadline: true, "agent-waiting": true, "job-finished": true, "brief-ready": true },
      urgent: { "priority-email": false, deadline: false, "agent-waiting": false, "job-finished": false, "brief-ready": false },
      quietHours: { enabled: true, start: "22:00", end: "07:00", timeZone: "America/Chicago" },
      sound: true,
    });
    expect(v.kinds.map((k: { id: string }) => k.id)).toEqual(["priority-email", "deadline", "agent-waiting", "job-finished", "brief-ready"]);
    expect(v.now).toEqual({ quiet: false, held: 0 });
  });

  test("updates part of it, keeps the rest, and refuses anything unknown or malformed", async () => {
    const r = router();
    const ok = await put(r, { kinds: { "job-finished": false }, quietHours: { start: "23:15", timeZone: "Europe/Berlin" } });
    expect(ok!.status).toBe(200);
    expect(getSettings().kinds["job-finished"]).toBe(false);
    expect(getSettings().quietHours).toEqual({ enabled: true, start: "23:15", end: "07:00", timeZone: "Europe/Berlin" });
    for (const bad of [{ kinds: { spam: true } }, { kinds: { deadline: "yes" } }, { quietHours: { start: "25:00" } },
      { quietHours: { timeZone: "Mars/Olympus" } }, { volume: 11 }, { sectors: [] }]) {
      const res = await put(r, bad);
      expect(res!.status).toBe(400);
    }
    expect(getSettings().quietHours.start).toBe("23:15");
  });

  test("turning quiet hours off sends what was held", async () => {
    now = at("23:00");
    await mail();
    expect(pushes).toHaveLength(0);
    await put(router(), { quietHours: { enabled: false } });
    expect(pushes).toHaveLength(1);
  });
});

describe("quiet hours", () => {
  const q = { enabled: true, start: "22:00", end: "07:00", timeZone: "America/Chicago" };
  test("a window that crosses midnight", () => {
    expect(inQuietHours(at("21:59"), q)).toBe(false);
    expect(inQuietHours(at("22:00"), q)).toBe(true);
    expect(inQuietHours(at("03:00"), q)).toBe(true);
    expect(inQuietHours(at("07:00"), q)).toBe(false);
    expect(inQuietHours(at("03:00"), { ...q, enabled: false })).toBe(false);
    expect(inQuietHours(at("03:00"), { ...q, start: "07:00" })).toBe(false); // start == end: off
  });
  test("a daytime window, and the end across a DST change", () => {
    const day = { ...q, start: "09:00", end: "17:00" };
    expect(inQuietHours(at("12:00"), day)).toBe(true);
    expect(inQuietHours(at("18:00"), day)).toBe(false);
    // US clocks go back at 2:00 on 2026-11-01: 23:30 CDT (UTC-5) to 07:00 CST (UTC-6) is 8.5 h.
    const t = Date.parse("2026-10-31T23:30:00-05:00");
    expect(quietHoursEnd(t, q)).toBe(Date.parse("2026-11-01T07:00:00-06:00"));
  });
  test("intervals for the job runner", () => {
    expect([interval(60_000), interval(5 * 60_000), interval(7_200_000), interval(30_000), interval(1_000)]).toEqual(["1m", "5m", "2h", "30s", "10s"]);
  });
});

describe("notification sound", () => {
  test("on by default; turning it off marks pushes silent; bad values are refused", async () => {
    expect(getSettings().sound).toBe(true);
    await mail();
    expect((await sent())[0].silent).toBeUndefined();
    expect(updateSettings({ sound: "no" })).toEqual({ error: "bad_value: sound" });
    updateSettings({ sound: false });
    expect(getSettings().sound).toBe(false);
    await notify({ sector: "builder", kind: "job-finished", title: "Builder", body: "Build ready" });
    expect((await sent())[1]).toMatchObject({ title: "Builder", silent: true });
    updateSettings({ sound: true });
    expect(getSettings().sound).toBe(true);
  });
});
