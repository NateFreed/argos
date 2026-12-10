// The browser bridge's pure parts: turn-taking from speech probabilities, resampling, the
// sentence splitter, WAV, the speed and the stop word. voice-bridge.js exports them under
// require(). The real speech detector (Silero) is tested on real audio in voice-vad.test.ts.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { parseWav } from "../src/voice/audio";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const B = require(join(import.meta.dir, "..", "src", "voice", "web", "voice-bridge.js"));

const RATE = 16000;
const FRAME = 320; // 20 ms

/** Deterministic noise so the tests never flake. */
function rng(seed = 1) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32) * 2 - 1; }

/** Voice-like sound at about `db` dBFS: a 150 Hz buzz with harmonics, syllable-shaped (4 per second). */
function voice(ms: number, db = -20, r = rng(3)): Float32Array {
  const n = (RATE * ms) / 1000, out = new Float32Array(n);
  const amp = Math.pow(10, db / 20) * 1.6;
  for (let i = 0; i < n; i++) {
    const t = i / RATE;
    const env = 0.55 + 0.45 * Math.sin(2 * Math.PI * 4 * t);
    out[i] = amp * env * (0.6 * Math.sin(2 * Math.PI * 150 * t) + 0.3 * Math.sin(2 * Math.PI * 300 * t) + 0.1 * Math.sin(2 * Math.PI * 450 * t)) + r() * 0.0005;
  }
  return out;
}

type Ev = { type: string; at: number; audio?: Float32Array; speechMs?: number; silenceMs?: number; forced?: boolean };
const SF = 512, SF_MS = 32; // the detector's frames: 32 ms at 16 kHz

/** A stretch of frames for Turns: `p` is the speech probability the detector would give, `db` the loudness. */
type Seg = { ms: number; p: number; db: number; mode?: string };
function frame(db: number, k: number) {
  const amp = Math.pow(10, db / 20) * Math.SQRT2;
  return Float32Array.from({ length: SF }, (_, i) => amp * Math.sin((2 * Math.PI * 150 * (k * SF + i)) / RATE));
}
function turns(segs: Seg[], t = new B.Turns()) {
  const evs: Ev[] = [];
  let k = 0;
  for (const s of segs) {
    if (s.mode) t.setMode(s.mode);
    for (let n = 0; n < Math.round(s.ms / SF_MS); n++, k++) {
      for (const e of t.push(frame(s.db, k), s.p)) evs.push({ ...e, at: (k + 1) * SF_MS });
    }
  }
  return { evs, t, ms: k * SF_MS };
}
const room = (ms: number, db = -60, p = 0.02): Seg => ({ ms, p, db });
const talk = (ms: number, db = -22, p = 0.95): Seg => ({ ms, p, db });
const kinds = (evs: Ev[]) => evs.map(e => e.type);

describe("turn-taking (Turns, from speech probabilities)", () => {
  test("one turn: ends 1 s after the last likely speech, with the pre-roll and a short tail", () => {
    const { evs } = turns([room(1500), talk(1200), room(2000)]);
    expect(kinds(evs)).toEqual(["start", "turn"]);
    const t = evs[1]!;
    expect(t.at).toBeGreaterThanOrEqual(2700 + 1000);
    expect(t.at).toBeLessThanOrEqual(2700 + 1000 + 2 * SF_MS);
    expect(t.speechMs!).toBeGreaterThan(1100);
    const ms = (t.audio!.length / RATE) * 1000;
    expect(ms).toBeGreaterThanOrEqual(1200 + 300);               // the speech and the pre-roll
    expect(ms).toBeLessThanOrEqual(1200 + 320 + 300 + 2 * SF_MS); // plus at most the tail
    expect(B.frameDb(t.audio!.slice(0, SF))).toBeLessThan(-55);   // the pre-roll is the quiet bit before
  });

  test("loud noise the detector doesn't call speech never opens or holds a turn (a fan, the air conditioning)", () => {
    expect(turns([room(1000), { ms: 8000, p: 0.1, db: -20 }]).evs).toEqual([]);
    // Talking with a fan on: the turn still ends 1 s after the words, however loud the fan.
    const { evs } = turns([room(1000, -30, 0.05), talk(1500, -18), { ms: 6000, p: 0.1, db: -30 }]);
    expect(kinds(evs)).toEqual(["start", "turn"]);
    expect(evs[1]!.at).toBeLessThanOrEqual(2500 + 1000 + 2 * SF_MS);
  });

  test("the hard rule: 1 s without likely speech ends the turn, even if the detector hovers just under it", () => {
    const { evs } = turns([room(1000), talk(800), { ms: 5000, p: 0.45, db: -25 }]);
    expect(kinds(evs)).toEqual(["start", "turn"]);
    expect(evs[1]!.at).toBeLessThanOrEqual(1800 + 1000 + 2 * SF_MS);
  });

  test("a pause under a second doesn't split the turn; over a second it does", () => {
    expect(kinds(turns([room(1000), talk(800), room(700), talk(800), room(1500)]).evs)).toEqual(["start", "turn"]);
    expect(kinds(turns([room(1000), talk(800), room(1200), talk(800), room(1500)]).evs)).toEqual(["start", "turn", "start", "turn"]);
  });

  test("short blips are ignored: under 96 ms opens nothing, under 300 ms is dropped as short", () => {
    expect(turns([room(1000), talk(64), room(1500)]).evs).toEqual([]);
    expect(kinds(turns([room(1000), talk(200), room(1500)]).evs)).toEqual(["start", "short"]);
  });

  test("speech too quiet or too close to the room's noise doesn't start a turn (far-off voices)", () => {
    expect(turns([room(1000), talk(1500, -62), room(1500)]).evs).toEqual([]);         // under -55 dBFS
    expect(turns([room(2000, -35, 0.05), talk(1500, -33), room(1500)]).evs).toEqual([]); // 2 dB over the room
    expect(kinds(turns([room(2000, -35, 0.05), talk(1500, -24), room(1500)]).evs)).toEqual(["start", "turn"]);
  });

  test("a turn is cut at the maximum length", () => {
    const t = turns([room(500), talk(47000)]).evs.find(e => e.type === "turn")!;
    expect(t.audio!.length / RATE).toBeLessThanOrEqual(45.5);
  });

  test("endTurn (send now) ends a turn at once, or sends what was heard if nothing was detected", () => {
    const a = turns([room(1000), talk(800)]);
    const now = a.t.endTurn();
    expect(now.type).toBe("turn");
    expect(now.forced).toBe(true);
    expect(now.audio.length / RATE).toBeGreaterThan(0.8);
    // Nothing detected (say the detector misses him in a loud room): the last stretch is sent.
    const b = turns([room(3000, -30, 0.1)]);
    const sent = b.t.endTurn();
    expect(sent.type).toBe("turn");
    expect(sent.audio.length / RATE).toBeCloseTo(3, 0);
    expect(b.t.endTurn()).toBeNull();                       // nothing new since
    const c = turns([room(500)]); c.t.setMode("barge");
    expect(c.t.endTurn()).toBeNull();                       // only while listening
  });
});

describe("talking over a reply (barge-in)", () => {
  test("~250 ms of clear, loud speech interrupts, and the new turn keeps its pre-roll", () => {
    const { evs } = turns([room(1000), { ...room(1000), mode: "barge" }, talk(1200, -18), room(1500)]);
    const barge = evs.find(e => e.type === "barge")!;
    expect(barge).toBeDefined();
    const talkFrom = 2 * Math.round(1000 / SF_MS) * SF_MS;   // whole frames: 1984 ms
    expect(barge.at).toBeGreaterThanOrEqual(talkFrom + 250);
    expect(barge.at).toBeLessThanOrEqual(talkFrom + 250 + 2 * SF_MS);
    const turn = evs.find(e => e.type === "turn")!;
    expect((turn.audio!.length / RATE) * 1000).toBeGreaterThanOrEqual(1200 + 250);
    expect(B.frameDb(turn.audio!.slice(0, SF))).toBeLessThan(-55);
  });

  test("its own voice leaking back quietly (echo residue) doesn't interrupt, even though it is speech", () => {
    expect(turns([room(500), { ...talk(4000, -48), mode: "barge" }, room(500)]).evs).toEqual([]);
  });

  test("a loud sound that isn't speech doesn't interrupt; nor does a short burst of speech", () => {
    expect(turns([room(500), { ms: 2000, p: 0.3, db: -10, mode: "barge" }]).evs).toEqual([]);
    expect(turns([room(500), { ...talk(160, -15), mode: "barge" }, room(1000)]).evs).toEqual([]);
  });

  test("speech that would start a turn when listening may be too quiet to interrupt", () => {
    expect(kinds(turns([room(1000), talk(1000, -44), room(1500)]).evs)).toEqual(["start", "turn"]);
    expect(turns([room(1000), { ...talk(1000, -44), mode: "barge" }, room(1500)]).evs).toEqual([]);
  });
});

describe("the loudness stand-in (EnergyProb)", () => {
  test("quiet room low, voice above it high, and it settles on steady noise", () => {
    const e = new B.EnergyProb();
    let p = 0;
    for (let k = 0; k < 50; k++) p = e.prob(frame(-60, k));
    expect(p).toBeLessThan(0.2);
    expect(e.prob(frame(-25, 51))).toBeGreaterThan(0.9);
  });
});

describe("speaking speed", () => {
  test("clampRate keeps 0.8 to 1.4 in steps of 0.05", () => {
    expect(B.clampRate(1.1)).toBe(1.1);
    expect(B.clampRate("1.23")).toBe(1.25);
    expect(B.clampRate(3)).toBe(1.4);
    expect(B.clampRate(0.1)).toBe(0.8);
    expect(B.clampRate("fast")).toBeNull();
    expect(B.clampRate(null)).toBeNull();
    expect(B.RATE.normal).toBe(1.1);
  });
});

describe("resampler", () => {
  for (const inRate of [48000, 44100]) {
    test(`${inRate} -> 16000 keeps length and pitch across chunks`, () => {
      const r = new B.Resampler(inRate, 16000);
      const secs = 1, f = 440;
      const input = Float32Array.from({ length: inRate * secs }, (_, i) => Math.sin((2 * Math.PI * f * i) / inRate));
      const chunks: Float32Array[] = [];
      for (let i = 0; i < input.length; i += 2048) chunks.push(r.push(input.slice(i, i + 2048)));
      const out = B.concat(chunks) as Float32Array;
      expect(Math.abs(out.length - 16000 * secs)).toBeLessThan(5);
      let crossings = 0;
      for (let i = 1; i < out.length; i++) if (out[i - 1]! < 0 !== out[i]! < 0) crossings++;
      expect(Math.abs(crossings / 2 - f)).toBeLessThan(3);
      const peak = out.slice(100).reduce((m, x) => Math.max(m, Math.abs(x)), 0);
      expect(peak).toBeGreaterThan(0.85);
    });
  }

  test("framer cuts 20 ms frames whatever the chunk size", () => {
    const fr = new B.Framer(FRAME);
    let n = 0;
    for (const size of [100, 700, 13, 2048, 1]) n += fr.push(new Float32Array(size)).length;
    expect(n).toBe(Math.floor((100 + 700 + 13 + 2048 + 1) / FRAME));
  });
});

describe("WAV", () => {
  test("the bridge's 16 kHz WAV is what the hub expects, and round-trips", () => {
    const samples = voice(500);
    const bytes = B.encodeWav(samples, 16000) as Uint8Array;
    const hub = parseWav(bytes)!;
    expect([hub.rate, hub.channels, hub.bits, hub.samples.length]).toEqual([16000, 1, 16, samples.length]);
    const back = B.decodeWav(bytes);
    expect(back.rate).toBe(16000);
    expect(Math.abs(back.samples[1234] - samples[1234]!)).toBeLessThan(1 / 16000);
    expect(B.decodeWav(new TextEncoder().encode("nope"))).toBeNull();
  });
});

describe("sentence splitter", () => {
  const split = (pieces: string[]) => {
    const s = new B.SentenceSplitter();
    const out: string[] = [];
    for (const p of pieces) out.push(...s.push(p));
    return [out, s.flush()] as [string[], string[]];
  };

  test("cuts sentences as soon as the next one starts, streamed in any pieces", () => {
    const text = "You have two things due. The FSII essay is due Friday! Want a plan? Okay";
    for (const size of [1, 3, 7, 100]) {
      const pieces = text.match(new RegExp(`[\\s\\S]{1,${size}}`, "g"))!;
      const [early, rest] = split(pieces);
      expect([...early, ...rest]).toEqual(["You have two things due.", "The FSII essay is due Friday!", "Want a plan?", "Okay"]);
    }
  });

  test("the first sentence comes out before the reply ends", () => {
    const s = new B.SentenceSplitter();
    expect(s.push("Sure. ")).toEqual(["Sure."]);
    expect(s.push("It's due")).toEqual([]);
  });

  test("doesn't cut at decimals, titles, initials or e.g.", () => {
    const [a, b] = split(["Okay. Dr. Hale moved it to 3.5 p.m. tomorrow, e.g. after class. J. R. Smith agreed. Mr. Lee too."]);
    expect([...a, ...b]).toEqual(["Okay.", "Dr. Hale moved it to 3.5 p.m. tomorrow, e.g. after class.", "J. R. Smith agreed.", "Mr. Lee too."]);
    const [c, d] = split(["It starts at 3 p.m. Then we eat."]);
    expect([...c, ...d]).toEqual(["It starts at 3 p.m.", "Then we eat."]);
  });

  test("the first piece is cut early, at a pause, so the voice starts sooner; later ones are whole sentences", () => {
    const [a, b] = split(["You have the FSII essay due Friday, and the statistics set due Thursday, so start with stats. Then the essay, after lunch."]);
    expect([...a, ...b]).toEqual(["You have the FSII essay due Friday,", "and the statistics set due Thursday, so start with stats.", "Then the essay, after lunch."]);
    const [c, d] = split(["You have a statistics problem set due this Thursday and an FSII essay due this Friday at eleven fifty nine."]);
    expect([...c, ...d]).toEqual(["You have a statistics problem set due this Thursday", "and an FSII essay due this Friday at eleven fifty nine."]);
    const [e, f] = split(["Sure, that works. The essay has 2,000 words."]);
    expect([...e, ...f]).toEqual(["Sure, that works.", "The essay has 2,000 words."]);
  });

  test("quotes and brackets stay with their sentence; newlines cut; very long ones are broken up", () => {
    const [a, b] = split(['He said "fine." Then left.\nNext line']);
    expect([...a, ...b]).toEqual(['He said "fine."', "Then left.", "Next line"]);
    const long = "This sentence goes on and on, " + "with one more clause, ".repeat(15) + "and ends.";
    const [c, d] = split([long]);
    const all = [...c, ...d];
    expect(all.length).toBeGreaterThan(1);
    for (const s of all) expect(s.length).toBeLessThanOrEqual(220);
    expect(all.join(" ")).toBe(long);
  });

  test("speakable text has no markdown, links or emoji", () => {
    expect(B.speakable("**Sure!** See https://x.example/a 🎉 `code` # done")).toBe("Sure! See a link code done");
  });
});

describe("stop word", () => {
  test("only 'stop' on its own", () => {
    for (const s of ["stop", "Stop.", " STOP! ", "Stop?"]) expect([s, B.isStopWord(s)]).toEqual([s, true]);
    for (const s of ["stop it", "don't stop", "Stop the timer.", "stopping", ""]) expect([s, B.isStopWord(s)]).toEqual([s, false]);
  });
});

describe("server-sent events reader", () => {
  test("parses events split across chunks", async () => {
    const raw = ': reply\n\nevent: delta\ndata: {"text":"Hel"}\n\nevent: delta\r\ndata: {"text":"lo."}\r\n\r\n: ping\n\nevent: done\ndata: {}\n\n';
    const parts = raw.match(/[\s\S]{1,5}/g)!;
    const body = new ReadableStream({ start(c) { for (const p of parts) c.enqueue(new TextEncoder().encode(p)); c.close(); } });
    const got: [string, unknown][] = [];
    await B.readEvents(body, (n: string, d: unknown) => got.push([n, d]));
    expect(got).toEqual([["delta", { text: "Hel" }], ["delta", { text: "lo." }], ["done", {}]]);
  });
});
