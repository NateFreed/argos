import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { openDb } from "../src/db";
import { hubTimeZone, initHubZone, onZoneChange, pickDevice, reportDeviceZone, resetHubZone, setZoneMode, zoneStatus } from "../src/hubtz";
import { getSettings, initNotify, updateSettings } from "../src/notify/index";
import { Scheduler } from "../src/jobs/index";
import { registerDrop } from "../src/drop/index";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const T0 = Date.parse("2027-01-04T12:00:00Z");
const clock = { now: T0 };
const saved = process.env.HUB_TZ;
afterEach(() => { resetHubZone(); if (saved === undefined) delete process.env.HUB_TZ; else process.env.HUB_TZ = saved; });
const fresh = () => { clock.now = T0; const db = new Database(":memory:", { strict: true }); initHubZone(db, { now: () => clock.now, log: () => {} }); return db; };

describe("the hub time zone", () => {
  test("falls back to HUB_TZ, then Chicago, when nothing is known", () => {
    delete process.env.HUB_TZ;
    fresh();
    expect(hubTimeZone()).toBe("America/Chicago");
    expect(zoneStatus().source).toBe("fallback");
    process.env.HUB_TZ = "Europe/London";
    expect(hubTimeZone()).toBe("Europe/London");
    process.env.HUB_TZ = "Not/AZone";
    expect(hubTimeZone()).toBe("America/Chicago");
  });

  test("Automatic adopts the zone of the device that said hello last, and logs the change", () => {
    const db = fresh();
    const seen: string[] = [];
    onZoneChange((z, from) => seen.push(`${from}>${z}`));
    expect(reportDeviceZone({ id: "a", client: "Mac", tz: "America/Denver" })).toBe(true);
    expect(hubTimeZone()).toBe("America/Denver");
    clock.now += 60_000;
    expect(reportDeviceZone({ id: "a", client: "Mac", tz: "America/Denver" })).toBe(false);   // no news
    clock.now += 60_000;
    expect(reportDeviceZone({ id: "b", client: "Linux", tz: "Asia/Tokyo" })).toBe(true);
    expect(hubTimeZone()).toBe("Asia/Tokyo");
    expect(seen).toEqual(["America/Chicago>America/Denver", "America/Denver>Asia/Tokyo"]);
    expect(zoneStatus().recent.map(r => r.to)).toEqual(["Asia/Tokyo", "America/Denver"]);
    expect(reportDeviceZone({ id: "c", client: "iPhone", tz: "Not/AZone" })).toBe(false);   // junk is ignored
    expect(hubTimeZone()).toBe("Asia/Tokyo");
    // the choice survives a restart
    resetHubZone();
    initHubZone(db, { now: () => clock.now, log: () => {} });
    expect(hubTimeZone()).toBe("Asia/Tokyo");
  });

  test("a phone seen in the last 12 h wins over a newer hello from a computer", () => {
    fresh();
    reportDeviceZone({ id: "p", client: "iPhone", tz: "Europe/Paris" });
    clock.now += 3 * 3_600_000;
    reportDeviceZone({ id: "m", client: "Mac", tz: "America/Chicago" });   // the Mac left open at home restarts
    expect(hubTimeZone()).toBe("Europe/Paris");
    clock.now += 10 * 3_600_000;   // 13 h since the phone
    reportDeviceZone({ id: "m", client: "Mac", tz: "America/Chicago" });
    expect(hubTimeZone()).toBe("America/Chicago");
    expect(pickDevice([{ id: "x", client: "iPhone", name: null, tz: "Not/AZone", seen_at: T0 }], T0)).toBeNull();
  });

  test("a fixed zone ignores devices; Automatic goes back to following them", () => {
    fresh();
    reportDeviceZone({ id: "p", client: "iPhone", tz: "Europe/Paris" });
    expect(setZoneMode("Asia/Kolkata")).toMatchObject({ zone: "Asia/Kolkata", source: "fixed", mode: "Asia/Kolkata" });
    reportDeviceZone({ id: "p", client: "iPhone", tz: "America/Los_Angeles" });
    expect(hubTimeZone()).toBe("Asia/Kolkata");
    expect(setZoneMode("Mars/Olympus")).toEqual({ error: "bad_time_zone" });
    expect(setZoneMode("auto")).toMatchObject({ zone: "America/Los_Angeles", source: "device", device: "iPhone" });
  });

  test("an app's hello carries the zone, and the settings API shows it", async () => {
    const db = fresh();
    const dir = mkdtempSync(join(tmpdir(), "tz-"));
    try {
      const app = { handle: async () => new Response("no", { status: 404 }) };
      registerDrop(app, db, { root: join(dir, "Drop"), hosts: ["h.ts.net"], publish: () => {}, log: () => {}, freeBytes: () => 1e12 });
      const hello = (tz: unknown) => app.handle(new Request("http://127.0.0.1/api/drop/devices", {
        method: "POST", headers: { Host: "h.ts.net", Origin: "https://h.ts.net", "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" },
        body: JSON.stringify({ id: "a".repeat(20), name: "The owner's iPhone", client: "iPhone", tz }),
      }));
      // registerDrop wraps the app's handle
      expect((await hello("Pacific/Auckland")).status).toBe(200);
      expect(hubTimeZone()).toBe("Pacific/Auckland");
      expect((await hello("nonsense")).status).toBe(200);
      expect(hubTimeZone()).toBe("Pacific/Auckland");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("quiet hours", () => {
  test("follow the hub zone unless the owner fixed one", () => {
    const db = fresh();
    initNotify(db, { now: () => clock.now, log: () => {}, every: () => {} });
    reportDeviceZone({ id: "p", client: "iPhone", tz: "Asia/Tokyo" });
    expect(getSettings().quietHours.timeZone).toBe("Asia/Tokyo");
    updateSettings({ quietHours: { start: "23:00" } });   // saving other things does not fix the zone
    reportDeviceZone({ id: "p", client: "iPhone", tz: "Europe/Paris" });
    expect(getSettings().quietHours).toMatchObject({ start: "23:00", timeZone: "Europe/Paris" });
    updateSettings({ quietHours: { timeZone: "America/Denver" } });
    reportDeviceZone({ id: "p", client: "iPhone", tz: "Asia/Tokyo" });
    expect(getSettings().quietHours.timeZone).toBe("America/Denver");
    updateSettings({ quietHours: { timeZone: "auto" } });
    expect(getSettings().quietHours.timeZone).toBe("Asia/Tokyo");
  });
});

describe("jobs follow the hub zone", () => {
  const CT = "America/Chicago", PT = "America/Los_Angeles", ET = "America/New_York";
  function sched(zone: { v: string }) {
    clock.now = Date.parse("2027-01-04T11:00:00Z");   // 5:00 CST
    const db = openDb(":memory:");
    const s = new Scheduler({ now: () => clock.now, log: () => {}, zone: () => zone.v });
    const fired: number[] = [];
    s.register({ name: "morning", cron: "30 6 * * *", catchUp: true, run: async () => { fired.push(clock.now); } });
    s.attach(db);   // it ran yesterday at 6:30 CT
    db.query("INSERT INTO jobs_runs (job, trigger, started_at, ended_at, ok) VALUES ('morning', 'schedule', $t, $t, 1)").run({ t: Date.parse("2027-01-03T12:30:00Z") });
    s.startManual(db);
    const advance = async (to: string) => { clock.now = Date.parse(to); for (const p of s.tick()) await p; };
    return { s, db, fired, advance };
  }
  const info = (s: Scheduler) => s.list()[0]!;

  test("fires at 6:30 local time of the current zone", async () => {
    const zone = { v: CT };
    const { s, fired, advance } = sched(zone);
    await advance("2027-01-04T11:00:30Z");
    expect(info(s).nextRunAt).toBe("2027-01-04T12:30:00.000Z");
    expect(info(s).tz).toBe(CT);
    zone.v = PT;   // the owner lands in California before the brief (3:00 PT)
    await advance("2027-01-04T11:00:40Z");
    expect(fired).toEqual([]);   // yesterday's 4:30 PT run is not a missed 6:30 PT slot
    await advance("2027-01-04T12:31:00Z");   // 6:31 CT, 4:31 PT: not yet
    expect(fired).toEqual([]);
    expect(info(s).tz).toBe(PT);
    expect(info(s).nextRunAt).toBe("2027-01-04T14:30:00.000Z");
    await advance("2027-01-04T14:30:01Z");
    expect(fired.length).toBe(1);
  });

  test("a move after the brief ran does not run it twice that day", async () => {
    const zone = { v: CT };
    const { s, fired, advance } = sched(zone);
    await advance("2027-01-04T12:30:01Z");   // 6:30 CT: fires
    expect(fired.length).toBe(1);
    zone.v = PT;   // 4:30 PT: the 6:30 PT slot is two hours away, but it is the same day's brief
    await advance("2027-01-04T12:40:00Z");
    await advance("2027-01-04T14:31:00Z");
    expect(fired.length).toBe(1);
    expect(info(s).nextRunAt).toBe("2027-01-05T14:30:00.000Z");   // tomorrow 6:30 PT
    await advance("2027-01-05T14:31:00Z");
    expect(fired.length).toBe(2);
  });

  test("moving east past the slot before it ran does not skip the brief", async () => {
    const zone = { v: CT };
    const { s, fired, advance } = sched(zone);
    zone.v = ET;   // 5:00 CT is 6:00 ET: the slot is half an hour away
    await advance("2027-01-04T11:20:00Z");
    expect(info(s).nextRunAt).toBe("2027-01-04T11:30:00.000Z");
    await advance("2027-01-04T11:31:00Z");
    expect(fired.length).toBe(1);
    // and: the slot already passed in the new zone and nothing ran today -> catch up once, now
    const z2 = { v: CT };
    const b = sched(z2);
    z2.v = "Europe/London";   // 11:00Z is 11:00 in London: 6:30 passed
    await b.advance("2027-01-04T11:00:30Z");
    expect(b.fired.length).toBe(1);
    await b.advance("2027-01-04T11:10:00Z");
    expect(b.fired.length).toBe(1);
    expect(info(b.s).nextRunAt).toBe("2027-01-05T06:30:00.000Z");
  });

  test("a pinned zone never moves", async () => {
    const zone = { v: CT };
    clock.now = Date.parse("2027-01-04T11:00:00Z");
    const s = new Scheduler({ now: () => clock.now, log: () => {}, zone: () => zone.v });
    s.register({ name: "utc", cron: "0 12 * * *", tz: "UTC", run: async () => {} });
    s.startManual(openDb(":memory:"));
    zone.v = PT; s.tick();
    expect(s.list()[0]!.tz).toBe("UTC");
    expect(s.list()[0]!.nextRunAt).toBe("2027-01-04T12:00:00.000Z");
  });
});
