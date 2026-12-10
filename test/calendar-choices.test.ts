// Events-calendar series, the owner's preferences and answers, sign-up questions, settings and
// done marks. Every fixture here is made up.
import { describe, expect, test } from "bun:test";
import { pollFeeds } from "../src/calendar/feeds";
import { bookedBy, isGenericTitle, seriesKey, seriesTitle, signupHint } from "../src/calendar/series";
import type { CalStore } from "../src/calendar/store";
import { ics, makeCal, VTZ_CHICAGO, vevent } from "./calendar-helpers";

const NOW = Date.parse("2027-01-10T18:00:00Z"); // Sun Jan 10, noon CST
const TZ = "America/Chicago";

function schoolFeed() {
  const e = (uid: string, title: string, start: string, end: string, more: Record<string, string> = {}) =>
    vevent({ UID: uid, SUMMARY: title, "DTSTART;TZID=America/Chicago:": start, "DTEND;TZID=America/Chicago:": end, ...more });
  return ics("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Example School//EN", ...VTZ_CHICAGO,
    ...e("pr-1@school.example", "Plato Reading Group", "20270112T190000", "20270112T200000", { LOCATION: "Library 2" }),
    ...e("pr-2@school.example", "Plato Reading Group (Week 2)", "20270119T190000", "20270119T200000", { LOCATION: "Library 3" }),
    ...e("oc-1@school.example", "Opera Club", "20270113T180000", "20270113T190000"),
    ...e("oc-2@school.example", "Opera Club", "20270120T180000", "20270120T190000"),
    ...e("fx-1@school.example", "Final Exam", "20270114T090000", "20270114T110000", { LOCATION: "Hall A", DESCRIPTION: "Booked in the Room Scheduler by registrar@school.example." }),
    ...e("fx-2@school.example", "Final Exam", "20270114T090000", "20270114T110000", { LOCATION: "Hall B", DESCRIPTION: "Booked in the Room Scheduler by dean@school.example." }),
    ...e("gala@school.example", "Spring Gala", "20270122T190000", "20270122T220000", { DESCRIPTION: "Dinner and dancing. RSVP by Friday, Jan 15 at 5 pm: https://forms.gle/example" }),
    ...e("lunch@school.example", "Founders' Lunch", "20270119T120000", "20270119T130000", { DESCRIPTION: "Space is limited; sign up at the front desk." }),
    ...vevent({ UID: "chapel@school.example", SUMMARY: "Evening Chapel", "DTSTART;TZID=America/Chicago:": "20270111T210000", "DTEND;TZID=America/Chicago:": "20270111T213000", RRULE: "FREQ=WEEKLY;COUNT=3" }),
    "END:VCALENDAR");
}

async function withSchool(now = NOW) {
  const t = await makeCal({ nowMs: now, schoolDomains: ["school.example"] });
  await pollFeeds(t.store, {
    readFeeds: () => ({ feeds: [{ name: "Events", kind: "events", url: "https://calendar.school.example/school.ics" }, { name: "Classes", kind: "classes", url: "https://calendar.school.example/courses.ics" }], problems: [] }),
    fetch: async url => new Response(url.endsWith("school.ics") ? schoolFeed() : ics("BEGIN:VCALENDAR", "VERSION:2.0", ...VTZ_CHICAGO,
      ...vevent({ UID: "c1", SUMMARY: "PHIL 101-2: [PHIL 101-2] Seminar", "DTSTART;TZID=America/Chicago:": "20270111T100000", "DTEND;TZID=America/Chicago:": "20270111T111500" }), "END:VCALENDAR")),
    now: () => t.clock.now, tz: TZ, box: "box",
  });
  return t;
}

const titles = (body: { events: { title: string }[] }) => body.events.map(e => e.title);
const school = (store: CalStore, uid: string) => store.bySourceUid("feed-events", uid)!;

describe("events-calendar series", () => {
  test("grouping: recurring UID, else the title, plus organizer or place when the title is generic", () => {
    expect(bookedBy("Talk.\nBooked in the Campus Room Scheduler by Someone@School.Example.\n[x]")).toBe("someone@school.example");
    expect(bookedBy("no booking line")).toBeNull();
    expect(seriesTitle("Plato Reading Group (Week 2)")).toBe("plato reading group");
    expect(seriesTitle("Opera Club #3 — Jan 20")).toBe("opera club");
    expect(isGenericTitle("final exam")).toBe(true);
    expect(isGenericTitle("law club meeting")).toBe(false);
    const k = (title: string, more: Partial<Parameters<typeof seriesKey>[0]> = {}) => seriesKey({ uid: "u", recurring: false, title, organizer: null, location: null, ...more });
    expect(k("Plato Reading Group", { location: "Library 2" })).toBe(k("Plato Reading Group (Week 2)", { location: "Library 3" }));
    expect(k("Final Exam", { organizer: "a@school.example" })).not.toBe(k("Final Exam", { organizer: "b@school.example" }));
    expect(k("Final Exam", { location: "Hall A" })).not.toBe(k("Final Exam", { location: "Hall B" }));
    expect(k("Evening Chapel", { recurring: true, uid: "chapel" })).toBe("uid:chapel");
  });

  test("an events-calendar sync records series and marks each event a choice", async () => {
    const { store } = await withSchool();
    const series = store.allSeries().map(s => s.title);
    expect(series).toEqual(["Evening Chapel", "Final Exam", "Final Exam", "Founders' Lunch", "Opera Club", "Plato Reading Group", "Spring Gala"]);
    expect(school(store, "pr-1@school.example").series_id).toBe(school(store, "pr-2@school.example").series_id);
    expect(school(store, "fx-1@school.example").series_id).not.toBe(school(store, "fx-2@school.example").series_id);
    expect(school(store, "fx-1@school.example").organizer).toBe("registrar@school.example");
    expect(store.bySource("feed-events").every(r => r.optional === 1)).toBe(true);
    expect(store.bySource("feed-classes").every(r => r.optional === 0)).toBe(true);
  });

  test("the default calendar leaves choices out; ?options=1 shows them with their series preference", async () => {
    const { get } = await withSchool();
    const plain = await (await get("/api/calendar?view=week&date=2027-01-11")).json();
    expect(titles(plain)).toEqual(["PHIL 101 Seminar"]);
    const opts = await (await get("/api/calendar?view=week&date=2027-01-11&options=1")).json();
    expect(titles(opts)).toContain("Plato Reading Group");
    const plato = opts.events.find((e: any) => e.title === "Plato Reading Group");
    expect(plato).toMatchObject({ optional: true, answer: null, series: { title: "Plato Reading Group", pref: "unset", setBy: null } });
  });

  test("series preferences: going shows them, not_interested hides them and only the owner can set it", async () => {
    const { get, post, store, clock } = await withSchool();
    const plato = school(store, "pr-1@school.example").series_id!;
    const opera = school(store, "oc-1@school.example").series_id!;
    let r = await post(`/api/calendar/series/${plato}/pref`, { pref: "going" });
    expect(r.status).toBe(200);
    expect((await r.json()).series).toMatchObject({ pref: "going", setBy: "owner", setAt: "2027-01-10T12:00:00-06:00" });
    let week = await (await get("/api/calendar?view=week&date=2027-01-11")).json();
    expect(titles(week)).toEqual(["PHIL 101 Seminar", "Plato Reading Group"]);

    // One meeting he'll skip: the event answer beats the series.
    const id = school(store, "pr-1@school.example").id;
    r = await post(`/api/calendar/events/${id}/answer`, { answer: "not_going" });
    expect(await r.json()).toMatchObject({ ok: true, answered: 1, event: { answer: "not_going", answeredBy: "owner" } });
    week = await (await get("/api/calendar?view=week&date=2027-01-11")).json();
    expect(titles(week)).toEqual(["PHIL 101 Seminar"]);
    expect((await post(`/api/calendar/events/${id}/answer`, { answer: "sure" })).status).toBe(400);

    // Never inferred: the secretary can't put a series out of sight.
    r = await post(`/api/calendar/series/${opera}/pref`, { pref: "not_interested", by: "secretary" });
    expect([r.status, (await r.json()).error]).toEqual([403, "only_owner_sets_not_interested"]);
    expect((await post(`/api/calendar/series/${opera}/pref`, { pref: "ask", by: "secretary" })).status).toBe(200);
    clock.now += 60_000;
    r = await post(`/api/calendar/series/${opera}/pref`, { pref: "not_interested" });
    expect((await r.json()).summary).toBe("Events calendar: Always goes to: Plato Reading Group. Never ask about: Opera Club.");
    expect(store.corrections()[0]).toMatchObject({ subject: "series", was: "ask", now: "not_interested", by: "owner" });
    const opts = await (await get("/api/calendar?view=week&date=2027-01-11&options=1")).json();
    expect(titles(opts)).not.toContain("Opera Club");
    expect((await post(`/api/calendar/series/${opera}/pref`, { pref: "maybe" })).status).toBe(400);
    expect((await post("/api/calendar/series/s_0000000000000000/pref", { pref: "going" })).status).toBe(404);

    const text = await (await get("/api/calendar/series/summary?format=text")).text();
    expect(text).toBe("Events calendar: Always goes to: Plato Reading Group. Never ask about: Opera Club.\n");
    const list = await (await get("/api/calendar/series")).json();
    expect(list.series.find((s: any) => s.id === plato)).toMatchObject({ pref: "going", upcoming: 2 });
  });

  test("options for a week: undecided choices, plus later events whose sign-up closes first", async () => {
    const { get, post, store } = await withSchool();
    await post(`/api/calendar/series/${school(store, "oc-1@school.example").series_id}/pref`, { pref: "going" });
    await post(`/api/calendar/series/${school(store, "fx-1@school.example").series_id}/pref`, { pref: "ask" });
    const body = await (await get("/api/calendar/options")).json(); // default: next week, from Mon Jan 11
    expect(body.week).toEqual({ from: "2027-01-11T00:00:00-06:00", to: "2027-01-18T00:00:00-06:00" });
    expect(body.options.map((e: any) => [e.title, e.date, e.series?.pref])).toEqual([
      ["Evening Chapel", "2027-01-11", "unset"],
      ["Plato Reading Group", "2027-01-12", "unset"],
      ["Final Exam", "2027-01-14", "ask"],
      ["Final Exam", "2027-01-14", "unset"],
      ["Spring Gala", "2027-01-22", "unset"],
    ]);
    const gala = body.options.at(-1);
    expect(gala).toMatchObject({ why: "RSVP by Fri Jan 15 at 5 pm", signup: { by: "2027-01-15T17:00:00-06:00", explicit: true } });
    expect(body.options[0].why).toBeNull();
    const later = await (await get("/api/calendar/options?week=2027-01-18")).json();
    expect(later.options.map((e: any) => e.title)).toEqual(["Evening Chapel", "Founders' Lunch", "Plato Reading Group (Week 2)", "Spring Gala"]);
    expect(later.options[1].why).toBe("Sign up needed (no deadline given)");
    expect((await get("/api/calendar/options?week=soon")).status).toBe(400);
  });

  test("sign-up hints", () => {
    const start = Date.parse("2027-01-22T01:00:00Z"); // Thu Jan 21, 7 pm CST
    expect(signupHint({ title: "Gala", description: "Please RSVP by Jan 18.", start }, TZ)!.why).toBe("RSVP by Mon Jan 18");
    expect(signupHint({ title: "Gala", description: "Register before Tuesday", start }, TZ)!.why).toBe("Register by Tue Jan 19");
    expect(signupHint({ title: "Gala", description: "Sign-ups due 1/20 at noon-ish", start }, TZ)!.why).toBe("Sign up by Wed Jan 20");
    expect(signupHint({ title: "Gala", url: "https://forms.gle/x", start }, TZ)).toMatchObject({ explicit: false, by: start });
    expect(signupHint({ title: "Gala", description: "Dinner and dancing.", start }, TZ)).toBeNull();
  });
});

describe("questions to the owner", () => {
  test("a sign-up is asked about within a week of its deadline, once, even when the series is unset", async () => {
    const { cal, notices, get, post, store, clock } = await withSchool();
    expect(await cal.askAboutSignups()).toBe(1); // the gala's RSVP closes Fri Jan 15
    expect(await cal.askAboutSignups()).toBe(0);
    const gala = school(store, "gala@school.example");
    expect(notices).toEqual([{
      sector: "secretary", kind: "agent-waiting", title: "Going to Spring Gala?", body: "Fri Jan 22, 7 pm · RSVP by Fri Jan 15 at 5 pm",
      url: `/?view=calendar&ask=${gala.id}`, dedupeKey: "ask:feed-events:gala@school.example:signup",
    }]);
    expect(store.classifications(1)[0]).toMatchObject({ subject: "signup", verdict: "needs-signup", why: "RSVP by Fri Jan 15 at 5 pm", engine: "rules" });

    // The lunch gives no deadline: asked a week before the lunch itself. A never-ask series isn't asked.
    await post(`/api/calendar/series/${school(store, "lunch@school.example").series_id}/pref`, { pref: "not_interested" });
    clock.now = Date.parse("2027-01-13T18:00:00Z");
    expect(await cal.askAboutSignups()).toBe(0);
    await post(`/api/calendar/series/${school(store, "lunch@school.example").series_id}/pref`, { pref: "unset" });
    expect(await cal.askAboutSignups()).toBe(1);
    expect(notices[1]!.body).toBe("Tue Jan 19, 12 pm · Sign up needed (no deadline given)");

    // The card behind the notification, and its answer.
    const one = await (await get(`/api/calendar/events/${gala.id}`)).json();
    expect(one.event).toMatchObject({ title: "Spring Gala", question: { kind: "signup", title: "Going to Spring Gala?" } });
    expect((await (await get("/api/calendar/questions")).json()).questions.map((q: any) => q.event.title)).toEqual(["Spring Gala", "Founders' Lunch"]);
    await post(`/api/calendar/events/${gala.id}/answer`, { answer: "going" });
    expect((await (await get("/api/calendar/questions")).json()).questions.map((q: any) => q.event.title)).toEqual(["Founders' Lunch"]);
    const week = await (await get("/api/calendar?view=week&date=2027-01-18")).json();
    expect(titles(week)).toContain("Spring Gala");
    expect((await get("/api/calendar/events/999999")).status).toBe(404);

    // Questions about events that have started are closed.
    clock.now = Date.parse("2027-01-19T19:00:00Z");
    await cal.askAboutSignups();
    expect(store.openQuestions()).toHaveLength(0);
  });

  test("corrections in words are kept with the classification they correct", async () => {
    const { post, get, store } = await withSchool();
    const id = school(store, "fx-1@school.example").id;
    const r = await post("/api/calendar/corrections", { eventId: id, now: "required", note: "finals are never optional" });
    expect(r.status).toBe(200);
    const body = await (await get("/api/calendar/classifications")).json();
    expect(body.corrections[0]).toMatchObject({ subject: "series", source: "feed-events", now: "required", note: "finals are never optional", by: "owner" });
    expect((await post("/api/calendar/corrections", { eventId: id })).status).toBe(400);
    expect((await post("/api/calendar/corrections", { eventId: 424242, now: "x" })).status).toBe(404);
  });
});

describe("settings and done marks", () => {
  test("GET/PUT /api/settings/calendar: the evening reminder, on by default", async () => {
    const { get, app } = await makeCal({ nowMs: NOW });
    expect(await (await get("/api/settings/calendar")).json()).toEqual({ eveningReminder: true });
    const put = (body: unknown, headers: Record<string, string> = {}) => app.handle(new Request("http://127.0.0.1:11500/api/settings/calendar", {
      method: "PUT", headers: { "Content-Type": "application/json", Host: "argos.example.ts.net", Origin: "https://argos.example.ts.net", "Sec-Fetch-Site": "same-origin", ...headers },
      body: JSON.stringify(body),
    }));
    expect(await (await put({ eveningReminder: false })).json()).toEqual({ eveningReminder: false });
    expect(await (await get("/api/settings/calendar")).json()).toEqual({ eveningReminder: false });
    expect((await put({ eveningReminder: "no" })).status).toBe(400);
    expect((await put({ somethingElse: true })).status).toBe(400);
    expect((await put({ eveningReminder: true }, { "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    expect((await put({ eveningReminder: true }, { "Content-Type": "text/plain" })).status).toBe(415);
  });

  test("POST /api/deadlines/:id/done and /undone", async () => {
    const { get, post, store } = await makeCal({ nowMs: NOW });
    const due = Date.parse("2027-01-12T05:59:00Z");
    store.upsert("imported-deadlines:901", { source: "imported-deadlines", sourceUid: "901/5", title: "Essay 1", course: "PHIL 101", kind: "deadline", start: due, end: due, provenance: "Imported deadlines, PHIL 101" });
    store.upsert("manual", { source: "manual", sourceUid: "m1", title: "Dinner", kind: "event", start: due, end: due + 3_600_000, provenance: "you" });
    const id = store.bySourceUid("imported-deadlines", "901/5")!.id;
    let r = await (await post(`/api/deadlines/${id}/done`)).json();
    expect(r).toMatchObject({ ok: true, done: true, doneAt: "2027-01-10T12:00:00-06:00" });
    let list = await (await get("/api/deadlines/upcoming")).json();
    expect(list.deadlines[0]).toMatchObject({ title: "Essay 1", done: true, from: "imported deadline" });
    r = await (await post(`/api/deadlines/${id}/undone`)).json();
    expect(r).toMatchObject({ done: false, doneAt: null });
    list = await (await get("/api/deadlines/upcoming")).json();
    expect(list.deadlines[0].done).toBe(false);
    expect((await post(`/api/deadlines/${store.bySourceUid("manual", "m1")!.id}/done`)).status).toBe(404);
    expect((await post(`/api/deadlines/${id}/done`, {}, { "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    expect((await post(`/api/deadlines/${id}/done`, {}, { "Content-Type": "text/plain" })).status).toBe(415);
    expect((await post(`/api/deadlines/${id}/done`, { by: "Not Valid!" })).status).toBe(400);
  });
});
