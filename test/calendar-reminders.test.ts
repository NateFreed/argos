import { describe, expect, test } from "bun:test";
import { plan, sendReminders, whatIsDue, type Notice } from "../src/calendar/reminders";
import { CalStore, type EventInput } from "../src/calendar/store";
import { openDb } from "../src/db";

const TZ = "America/Chicago";
const DUE = Date.parse("2027-01-13T05:59:00Z"); // Tue Jan 12, 11:59 pm CST

function deadline(over: Partial<EventInput> = {}): EventInput {
  return { source: "imported-deadlines", sourceUid: "901/5", title: "Essay", course: "PHIL 101", kind: "deadline", start: DUE, end: DUE, provenance: "Imported deadlines, PHIL 101 · Collected on the box", ...over };
}

function setup() {
  const store = new CalStore(openDb(":memory:"));
  const sent: Notice[] = [];
  const clock = { now: 0 };
  const run = (installed = true) => sendReminders(store, {
    notify: async n => { sent.push(n); return installed ? "notify" : "log"; }, now: () => clock.now, tz: TZ, canNotify: () => installed,
    evening: store.settings().eveningReminder,
  });
  return { store, sent, clock, run };
}

describe("deadline reminders", () => {
  test("wording names the work and the course in one line", () => {
    expect(whatIsDue({ title: "Essay", course: "PHIL 101-2" })).toBe("Essay for PHIL 101");
    expect(whatIsDue({ title: "PHIL 101 midterm", course: "PHIL 101" })).toBe("PHIL 101 midterm");
    expect(whatIsDue({ title: "RSVP for the fair", course: null })).toBe("RSVP for the fair");
  });

  test("the evening before at 8 pm and 3 hours before, each once", async () => {
    const { store, sent, clock, run } = setup();
    store.syncFeed("imported-deadlines:901", [deadline()]);
    clock.now = Date.parse("2027-01-12T01:00:00Z"); // Mon 7 pm: too early
    await run();
    expect(sent).toHaveLength(0);
    clock.now = Date.parse("2027-01-12T02:05:00Z"); // Mon 8:05 pm
    await run();
    await run();
    expect(sent.map(n => n.body)).toEqual(["Essay for PHIL 101 due tomorrow at 11:59 pm · imported deadline"]);
    expect(sent[0]).toMatchObject({ sector: "secretary", kind: "deadline", title: "Secretary" });
    expect(sent[0]!.url).toMatch(/^\/\?view=calendar&event=\d+$/);
    clock.now = Date.parse("2027-01-13T03:00:00Z"); // Tue 9:00 pm: 2 h 59 m before
    await run();
    await run();
    expect(sent.map(n => n.body)).toEqual(["Essay for PHIL 101 due tomorrow at 11:59 pm · imported deadline", "Essay for PHIL 101 due at 11:59 pm · imported deadline"]);
    expect(new Set(sent.map(n => n.dedupeKey)).size).toBe(2);
    clock.now = DUE + 60_000; // past due: nothing more
    await run();
    expect(sent).toHaveLength(2);
  });

  test("a moved due date gets fresh reminders; finished work gets none", async () => {
    const { store, sent, clock, run } = setup();
    store.syncFeed("imported-deadlines:901", [deadline()]);
    clock.now = Date.parse("2027-01-13T03:30:00Z");
    await run();
    store.syncFeed("imported-deadlines:901", [deadline({ start: DUE + 86_400_000, end: DUE + 86_400_000 })]);
    clock.now = Date.parse("2027-01-14T03:30:00Z");
    await run();
    expect(sent.map(n => n.body)).toEqual(["Essay for PHIL 101 due at 11:59 pm · imported deadline", "Essay for PHIL 101 due at 11:59 pm · imported deadline"]);
    store.syncFeed("imported-deadlines:901", [deadline({ start: DUE + 2 * 86_400_000, end: DUE + 2 * 86_400_000, details: { status: "done", grade: "95" } })]);
    clock.now = Date.parse("2027-01-15T03:30:00Z");
    await run();
    expect(sent).toHaveLength(2);
  });

  test("a deadline just after midnight gets one reminder, not two close together", () => {
    const r = { id: 1, source: "manual", source_uid: "x", feed: "m", title: "Form", start: Date.parse("2027-01-13T06:30:00Z"), end: 0, all_day: 0, start_date: null, end_date: null, location: null, course: null, kind: "deadline", status: "confirmed", provenance: "", url: null, details: null, sequence: 0, organizer: null, email_message_id: null, created_at: 0, updated_at: 0, resolved_at: null } as const;
    const p = plan(r as never, Date.parse("2027-01-13T03:30:00Z"), TZ);
    expect(p.map(x => [x.type, x.body])).toEqual([["soon", "Form due tomorrow at 12:30 am"]]);
  });

  test("a submitted mark on the imported deadline or the owner's done mark stops them", async () => {
    const { store, sent, clock, run } = setup();
    store.syncFeed("imported-deadlines:901", [deadline(), deadline({ sourceUid: "901/6", title: "Quiz", details: { status: "done" } })]);
    const essay = store.bySourceUid("imported-deadlines", "901/5")!;
    store.markDone(essay.source, essay.source_uid, "owner");
    clock.now = Date.parse("2027-01-12T02:05:00Z");
    await run();
    expect(sent).toHaveLength(0); // the quiz shows as submitted; the essay the owner marked done
    store.markUndone(essay.source, essay.source_uid);
    await run();
    expect(sent.map(n => n.body)).toEqual(["Essay for PHIL 101 due tomorrow at 11:59 pm · imported deadline"]);
  });

  test("the evening reminder can be turned off; the 3-hour one stays", async () => {
    const { store, sent, clock, run } = setup();
    expect(store.settings()).toEqual({ eveningReminder: true });
    store.saveSettings({ eveningReminder: false });
    store.syncFeed("imported-deadlines:901", [deadline()]);
    clock.now = Date.parse("2027-01-12T02:05:00Z");
    await run();
    expect(sent).toHaveLength(0);
    clock.now = Date.parse("2027-01-13T03:00:00Z");
    await run();
    expect(sent.map(n => n.body)).toEqual(["Essay for PHIL 101 due at 11:59 pm · imported deadline"]);
  });

  test("each reminder says where the deadline came from", async () => {
    const { store, sent, clock, run } = setup();
    store.syncFeed("email:m1", [deadline({ source: "found-in-email", sourceUid: "s1", title: "Reading response", allDay: true, startDate: "2027-01-13", endDate: "2027-01-14",
      start: Date.parse("2027-01-13T06:00:00Z"), end: Date.parse("2027-01-14T06:00:00Z") })]);
    clock.now = Date.parse("2027-01-13T02:30:00Z"); // Tue 8:30 pm
    await run();
    clock.now = Date.parse("2027-01-13T14:30:00Z"); // Wed 8:30 am
    await run();
    expect(sent.map(n => n.body)).toEqual([
      "Reading response for PHIL 101 due tomorrow · from an email",
      "Reading response for PHIL 101 due today · from an email",
    ]);
  });

  test("before notify() exists the reminder is logged, and sent for real once it does", async () => {
    const { store, sent, clock, run } = setup();
    store.syncFeed("imported-deadlines:901", [deadline()]);
    clock.now = Date.parse("2027-01-13T03:30:00Z");
    await run(false);
    await run(false);
    expect(sent).toHaveLength(1); // logged once, not every 5 minutes
    await run(true);
    expect(sent).toHaveLength(2);
    await run(true);
    expect(sent).toHaveLength(2);
  });
});
