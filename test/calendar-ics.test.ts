import { describe, expect, test } from "bun:test";
import { parseIcs } from "../src/calendar/ics";
import { courseTitle } from "../src/calendar/feeds";
import { isoInZone, localToUtc, spokenTime } from "../src/calendar/tz";
import { ics, TZ, VTZ_CHICAGO, vevent } from "./calendar-helpers";

const iso = (ms: number) => new Date(ms).toISOString();

describe("time zones", () => {
  test("America/Chicago wall clock to UTC, both sides of DST", () => {
    expect(iso(localToUtc({ y: 2027, m: 1, d: 4, h: 10, mi: 0, s: 0 }, TZ))).toBe("2027-01-04T16:00:00.000Z");
    expect(iso(localToUtc({ y: 2027, m: 3, d: 22, h: 10, mi: 0, s: 0 }, TZ))).toBe("2027-03-22T15:00:00.000Z");
    expect(isoInZone(Date.parse("2027-03-22T15:00:00Z"), TZ)).toBe("2027-03-22T10:00:00-05:00");
  });

  test("the spring gap moves forward; the repeated autumn hour is the first one (RFC 5545)", () => {
    expect(iso(localToUtc({ y: 2027, m: 3, d: 14, h: 2, mi: 30, s: 0 }, TZ))).toBe("2027-03-14T08:30:00.000Z"); // 3:30 CDT
    expect(iso(localToUtc({ y: 2027, m: 11, d: 7, h: 1, mi: 30, s: 0 }, TZ))).toBe("2027-11-07T06:30:00.000Z"); // 1:30 CDT
  });

  test("spoken times", () => {
    expect(spokenTime(Date.parse("2027-01-05T05:59:00Z"), TZ)).toBe("11:59 pm");
    expect(spokenTime(Date.parse("2027-01-05T23:00:00Z"), TZ)).toBe("5 pm");
    expect(spokenTime(Date.parse("2027-01-05T06:30:00Z"), TZ)).toBe("12:30 am");
  });
});

describe("parseIcs", () => {
  test("floating times with one VTIMEZONE (how some course sites write them) are read in that zone", () => {
    const text = ics(
      "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN", ...VTZ_CHICAGO,
      ...vevent({ UID: "a1", DTSTART: "20270104T100000", DTEND: "20270104T111500", SUMMARY: "PHIL 101-2: [PHIL 101-2] Seminar", LOCATION: "Hall B: Room 12" }),
      ...vevent({ UID: "a2", DTSTART: "20270322T100000", DTEND: "20270322T111500", SUMMARY: "PHIL 101-2: [PHIL 101-2] Seminar" }),
      "END:VCALENDAR");
    const p = parseIcs(text);
    expect(p.floatingTz).toBe(TZ);
    expect(p.events.map(e => [e.key, iso(e.start), iso(e.end)])).toEqual([
      ["a1", "2027-01-04T16:00:00.000Z", "2027-01-04T17:15:00.000Z"],
      ["a2", "2027-03-22T15:00:00.000Z", "2027-03-22T16:15:00.000Z"],
    ]);
    expect(p.events[0]!.location).toBe("Hall B: Room 12");
    expect(courseTitle(p.events[0]!.title)).toEqual({ title: "PHIL 101 Seminar", course: "PHIL 101", section: "PHIL 101-2" });
  });

  test("a weekly series across DST, with an EXDATE, a moved occurrence and a cancelled one", () => {
    const text = ics(
      "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN", ...VTZ_CHICAGO,
      ...vevent({
        UID: "series-1@example.edu", "DTSTART;TZID=America/Chicago:": "20270301T100000", "DTEND;TZID=America/Chicago:": "20270301T111500",
        RRULE: "FREQ=WEEKLY;BYDAY=MO;COUNT=5", "EXDATE;TZID=America/Chicago:": "20270315T100000", SUMMARY: "Reading group", LOCATION: "Room 12",
      }),
      ...vevent({
        UID: "series-1@example.edu", "RECURRENCE-ID;TZID=America/Chicago:": "20270322T100000",
        "DTSTART;TZID=America/Chicago:": "20270322T140000", "DTEND;TZID=America/Chicago:": "20270322T151500",
        SUMMARY: "Reading group (moved)", LOCATION: "Room 40",
      }),
      ...vevent({
        UID: "series-1@example.edu", "RECURRENCE-ID;TZID=America/Chicago:": "20270329T100000",
        "DTSTART;TZID=America/Chicago:": "20270329T100000", "DTEND;TZID=America/Chicago:": "20270329T111500",
        STATUS: "CANCELLED", SUMMARY: "Reading group",
      }),
      "END:VCALENDAR");
    const p = parseIcs(text);
    expect(p.events.map(e => [iso(e.start), e.title, e.location])).toEqual([
      ["2027-03-01T16:00:00.000Z", "Reading group", "Room 12"],      // CST
      ["2027-03-08T16:00:00.000Z", "Reading group", "Room 12"],      // CST (Mar 15 excluded)
      ["2027-03-22T19:00:00.000Z", "Reading group (moved)", "Room 40"], // 2 pm CDT; Mar 29 cancelled
    ]);
    // Occurrences are keyed by their original start, so a moved one keeps its identity.
    expect(p.events[2]!.key).toBe("series-1@example.edu#2027-03-22T15:00:00.000Z");
    expect(p.events.every(e => e.recurring)).toBe(true);
  });

  test("a series in a zone the file never defines still follows that zone's DST (system tz data)", () => {
    const text = ics("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//t//EN",
      ...vevent({ UID: "ldn", "DTSTART;TZID=Europe/London:": "20270322T090000", "DTEND;TZID=Europe/London:": "20270322T100000",
        RRULE: "FREQ=WEEKLY;COUNT=3", "EXDATE;TZID=Europe/London:": "20270405T090000", SUMMARY: "Call with London" }),
      "END:VCALENDAR");
    expect(parseIcs(text).events.map(e => [iso(e.start), iso(e.end)])).toEqual([
      ["2027-03-22T09:00:00.000Z", "2027-03-22T10:00:00.000Z"], // GMT
      ["2027-03-29T08:00:00.000Z", "2027-03-29T09:00:00.000Z"], // BST
    ]);
  });

  test("an endless series is cut to the window", () => {
    const text = ics("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//t//EN",
      ...vevent({ UID: "daily", "DTSTART;TZID=America/Chicago:": "20200101T090000", "DTEND;TZID=America/Chicago:": "20200101T093000", RRULE: "FREQ=DAILY", SUMMARY: "Standup" }),
      "END:VCALENDAR");
    const from = Date.parse("2027-01-01T00:00:00Z"), to = Date.parse("2027-01-08T00:00:00Z");
    const p = parseIcs(text, { from, to });
    expect(p.events).toHaveLength(7);
    expect(isoInZone(p.events[0]!.start, TZ)).toBe("2027-01-01T09:00:00-06:00");
  });

  test("all-day events: VALUE=DATE, multi-day, and with no DTEND", () => {
    const text = ics("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//t//EN",
      ...vevent({ UID: "break", "DTSTART;VALUE=DATE:": "20270118", "DTEND;VALUE=DATE:": "20270120", SUMMARY: "Winter break" }),
      ...vevent({ UID: "holiday", "DTSTART;VALUE=DATE:": "20270215", SUMMARY: "Founders' Day" }),
      "END:VCALENDAR");
    const [a, b] = parseIcs(text, { tz: TZ }).events;
    expect([a!.allDay, a!.startDate, a!.endDate, iso(a!.start), iso(a!.end)]).toEqual([true, "2027-01-18", "2027-01-20", "2027-01-18T06:00:00.000Z", "2027-01-20T06:00:00.000Z"]);
    expect([b!.startDate, b!.endDate]).toEqual(["2027-02-15", "2027-02-16"]);
  });

  test("UTC, other IANA zones and Outlook's Windows zone names", () => {
    const text = ics("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//t//EN",
      ...vevent({ UID: "u", DTSTART: "20270201T150000Z", DTEND: "20270201T160000Z", SUMMARY: "UTC" }),
      ...vevent({ UID: "l", "DTSTART;TZID=Europe/London:": "20270701T090000", SUMMARY: "London" }),
      ...vevent({ UID: "w", "DTSTART;TZID=Central Standard Time:": "20270701T090000", SUMMARY: "Outlook" }),
      "END:VCALENDAR");
    const ev = Object.fromEntries(parseIcs(text).events.map(e => [e.uid, iso(e.start)]));
    expect(ev).toEqual({ u: "2027-02-01T15:00:00.000Z", l: "2027-07-01T08:00:00.000Z", w: "2027-07-01T14:00:00.000Z" });
  });

  test("unfolds lines, unescapes text and decodes the HTML entities some feeds leave in", () => {
    const text = ics("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//t//EN", "BEGIN:VEVENT", "UID:x", "DTSTART:20270201T150000Z",
      "SUMMARY:Q&amp\\;A with Dr. Doe\\, and an extremely long title that the feed has to fold over",
      " two lines", "DESCRIPTION:Line one\\nLine two", "END:VEVENT", "END:VCALENDAR");
    const [e] = parseIcs(text).events;
    expect(e!.title).toBe("Q&A with Dr. Doe, and an extremely long title that the feed has to fold overtwo lines");
    expect(e!.description).toBe("Line one\nLine two");
  });

  test("rejects text that isn't a calendar", () => {
    expect(() => parseIcs("<html>Sign in</html>")).toThrow("not an iCalendar file");
  });
});
