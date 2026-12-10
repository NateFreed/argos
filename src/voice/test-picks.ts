// The blind voice test (/review/voices.html, an optional page outside the repo) keeps
// The owner's picks in the browser they listen in. It also sends each one here, so the results are on
// the box whichever device they used:
//   POST /api/voice/test-picks { build, line, device, pick, name?, order, revealed, blind }
//        pick null clears that line's pick (the page's Reset)
//   GET  /api/voice/test-picks?build= { picks }: newest first
// device is a random id the page keeps in localStorage, so a phone and the Mac count apart;
// client is only the kind of device, read from the User-Agent. blind: the pick was made before
// that line was revealed (null when an older page didn't record it).
// The table belongs to the voice module and is created here, apart from db.ts's migrations.

import { Database } from "bun:sqlite";

export type TestPick = {
  build: string; line: string; device: string; client: string; pick: string; name: string | null;
  order: string[]; revealed: boolean; blind: boolean | null; updated: string;
};
export type TestPickInput = Omit<TestPick, "updated" | "client" | "pick"> & { pick: string | null };

const MAX_ROWS = 5000;
const ID = /^[a-z][a-z0-9]{0,7}$/;

/** The kind of device, for telling a phone's picks from the Mac's at a glance. */
export function clientKind(ua: string | null): string {
  const u = ua || "";
  if (/iPhone/.test(u)) return "iPhone";
  if (/iPad/.test(u)) return "iPad";
  if (/Android/.test(u)) return "Android";
  if (/Macintosh|Mac OS X/.test(u)) return "Mac";
  if (/Windows/.test(u)) return "Windows";
  if (/Linux/.test(u)) return "Linux";
  return "other";
}

/** Checks a posted pick; returns the error code for a bad one. */
export function parseTestPick(b: Record<string, unknown>): TestPickInput | { error: string } {
  const { build, line, device, pick, name, order, revealed, blind } = b;
  if (typeof build !== "string" || !/^\d{14}$/.test(build)) return { error: "bad_build" };
  if (typeof line !== "string" || !/^[a-z0-9-]{1,40}$/.test(line)) return { error: "bad_line" };
  if (typeof device !== "string" || !/^[a-f0-9]{8,40}$/.test(device)) return { error: "bad_device" };
  if (pick !== null && (typeof pick !== "string" || !ID.test(pick))) return { error: "bad_pick" };
  if (name !== undefined && name !== null && (typeof name !== "string" || name.length > 120)) return { error: "bad_name" };
  if (!Array.isArray(order) || order.length > 12 || !order.every(x => typeof x === "string" && ID.test(x))) return { error: "bad_order" };
  if (typeof revealed !== "boolean") return { error: "bad_revealed" };
  if (blind !== null && typeof blind !== "boolean") return { error: "bad_blind" };
  return {
    build, line, device, pick: pick as string | null,
    name: typeof name === "string" ? name.replace(/[\u0000-\u001f\u007f]/g, " ").trim() || null : null,
    order: order as string[], revealed, blind: blind as boolean | null,
  };
}

export function voiceTestPicks(db: Database = new Database(":memory:")) {
  db.run(`CREATE TABLE IF NOT EXISTS voice_test_picks (
    build TEXT NOT NULL,
    line TEXT NOT NULL,
    device TEXT NOT NULL,
    client TEXT NOT NULL DEFAULT '',
    pick TEXT NOT NULL,
    name TEXT,
    order_json TEXT NOT NULL DEFAULT '[]',
    revealed INTEGER NOT NULL DEFAULT 0,
    blind INTEGER,
    updated TEXT NOT NULL,
    PRIMARY KEY (build, line, device)
  )`);
  const upsert = db.prepare(`INSERT INTO voice_test_picks (build, line, device, client, pick, name, order_json, revealed, blind, updated)
    VALUES ($build, $line, $device, $client, $pick, $name, $order, $revealed, $blind, $updated)
    ON CONFLICT (build, line, device) DO UPDATE SET client = excluded.client, pick = excluded.pick, name = excluded.name,
      order_json = excluded.order_json, revealed = excluded.revealed, blind = excluded.blind, updated = excluded.updated`);
  const remove = db.prepare("DELETE FROM voice_test_picks WHERE build = ? AND line = ? AND device = ?");
  const exists = db.prepare("SELECT 1 FROM voice_test_picks WHERE build = ? AND line = ? AND device = ?");
  const count = db.prepare("SELECT COUNT(*) AS n FROM voice_test_picks");
  const all = db.prepare("SELECT * FROM voice_test_picks ORDER BY updated DESC LIMIT 500");
  const ofBuild = db.prepare("SELECT * FROM voice_test_picks WHERE build = ? ORDER BY updated DESC LIMIT 500");
  type Row = { build: string; line: string; device: string; client: string; pick: string; name: string | null; order_json: string; revealed: number; blind: number | null; updated: string };
  const toPick = (r: Row): TestPick => ({
    build: r.build, line: r.line, device: r.device, client: r.client, pick: r.pick, name: r.name,
    order: JSON.parse(r.order_json), revealed: !!r.revealed, blind: r.blind === null ? null : !!r.blind, updated: r.updated,
  });
  return {
    /** Saves (or with pick null, clears) one line's pick from one device. False when the table is full. */
    save(p: TestPickInput, client: string, now = new Date()): boolean {
      if (p.pick === null) { remove.run(p.build, p.line, p.device); return true; }
      if (!exists.get(p.build, p.line, p.device) && (count.get() as { n: number }).n >= MAX_ROWS) return false;
      upsert.run({
        $build: p.build, $line: p.line, $device: p.device, $client: client, $pick: p.pick, $name: p.name,
        $order: JSON.stringify(p.order), $revealed: p.revealed ? 1 : 0, $blind: p.blind === null ? null : p.blind ? 1 : 0,
        $updated: now.toISOString(),
      });
      return true;
    },
    list(build?: string): TestPick[] {
      return ((build ? ofBuild.all(build) : all.all()) as Row[]).map(toPick);
    },
  };
}
export type VoiceTestPicks = ReturnType<typeof voiceTestPicks>;
