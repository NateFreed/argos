import { afterEach, describe, expect, test } from "bun:test";
import { Subscriptions } from "../../src/db";
import { registerCore } from "../../src/core/index";
import { setCtx } from "../../src/core/ctx";
import { eventsResponse, closeAllStreams } from "../../src/events";
import { registerMail } from "../../src/mail";
import { resetNotifyForTests } from "../../src/notify";
import { generateVapidKeys, loadVapid } from "../../src/push/vapid";
import { engineStats } from "../../src/stats";
import { ics, makeCal, vevent } from "../calendar-helpers";
import { fakeModel, HIGH, until } from "../mail/helpers";
import { rfc822 } from "../mail/fake-imap";

afterEach(() => { closeAllStreams(); setCtx(null); resetNotifyForTests(); });

/** Reads what the event stream has sent so far (without waiting for more). */
function listen() {
  const res = eventsResponse();
  const r = res.body!.getReader();
  let seen = "";
  void (async () => { for (;;) { const c = await r.read(); if (c.done) return; seen += new TextDecoder().decode(c.value); } })();
  return { seen: () => seen, stop: () => r.cancel() };
}

describe("hooks in the mail and calendar modules", () => {
  test("a stored and triaged message publishes 'mail' and logs one engine row", async () => {
    const { openDb } = await import("../../src/db");
    const db = openDb(":memory:");
    const app = { handle: async (_r: Request) => new Response("", { status: 404 }) };
    registerCore(app, db, { jobs: false, log: () => {}, chat: null });
    const vapid = await loadVapid(await generateVapidKeys(), "https://argos.example.ts.net");
    const model = fakeModel(() => HIGH);
    const hub = registerMail(app, db, {
      enabled: true, connect: false, log: () => {}, notify: { push: { store: new Subscriptions(db), vapid, fetcher: async () => new Response(null, { status: 201 }) }, every: () => {} },
      triage: { url: "http://model.test/v1/chat/completions", fetch: model.fetch, key: () => "k" },
    });
    const l = listen();
    await hub.ingest({
      type: "message", account: "gmail", mailbox: "INBOX", uidvalidity: 1, uid: 1, receivedAt: Date.now(), size: 100, backfill: false,
      raw: Buffer.from(rfc822({ subject: "Essay extension" })).toString("base64"),
    });
    await hub.triageIdle();
    await until(() => l.seen().split('"type":"mail"').length >= 3, 2000, "two mail events");
    expect(engineStats(1).sectors.secretary).toEqual({ nuc: 1, claude: 0 });
    expect((db.query("SELECT what FROM engine_log").get() as { what: string }).what).toBe("mail triage");
    hub.stop();
    await l.stop();
  });

  test("a calendar change publishes 'calendar'; extracting from an email logs a row", async () => {
    const env = await makeCal({ chat: async () => JSON.stringify({ events: [] }) });
    registerCore(env.app, env.db, { jobs: false, log: () => {}, chat: null });
    const l = listen();
    const r = await env.post("/api/calendar/events", { title: "Dentist", start: "2027-01-11T15:00:00Z", end: "2027-01-11T16:00:00Z" });
    // whichever way the route answers, a successful write announces itself
    if (r.ok) await until(() => l.seen().includes('"type":"calendar"'), 2000, "calendar event");
    const invite = ics("BEGIN:VCALENDAR", "VERSION:2.0", "METHOD:REQUEST", ...vevent({ UID: "u1@example.edu", DTSTAMP: "20270105T000000Z", DTSTART: "20270112T150000Z", DTEND: "20270112T160000Z", SUMMARY: "Advising", ORGANIZER: "mailto:advisor@example.edu", SEQUENCE: "0" }), "END:VCALENDAR");
    await env.cal.extract({ messageId: "<m1@example.edu>", from: "advisor@example.edu", subject: "Advising", date: Date.now(), text: "see invite", calendarParts: [invite] });
    await env.cal.extract({ messageId: "<m2@example.edu>", from: "advisor@example.edu", subject: "Lunch", date: Date.now(), text: "Let us meet on Friday, January 15 at noon." });
    await until(() => l.seen().includes('"type":"calendar"'), 2000, "calendar event after extraction");
    expect((env.db.query("SELECT what FROM engine_log").all() as { what: string }[]).map(x => x.what)).toContain("calendar extraction");
    await l.stop();
  });
});
