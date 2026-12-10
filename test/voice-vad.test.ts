// The real speech detector on real audio: Silero VAD v6 through the vendored onnxruntime-web
// (the same files the browser loads from /review/vendor/), driving the bridge's Turns.
// Speech is Kokoro (test/fixtures/voice/), mixed with fan-like noise at about -30 dBFS, coughs
// and a door, as in a real room.
import { beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { brown, cough, door, overlay, pink, RATE, seq, silence, speech } from "./voice-sounds";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const B = require(join(import.meta.dir, "..", "src", "voice", "web", "voice-bridge.js"));
const VENDOR = join(import.meta.dir, "..", "src", "voice", "web", "vendor");
const SF = 512, SF_MS = 32;

let ort: any, session: any;
beforeAll(async () => {
  ort = require(join(VENDOR, "ort-1.22.0", "ort.wasm.min.js"));
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = join(VENDOR, "ort-1.22.0") + "/";
  const model = new Uint8Array(await Bun.file(join(VENDOR, "silero-vad-v6", "silero_vad_v6.onnx")).arrayBuffer());
  session = await ort.InferenceSession.create(model, { executionProviders: ["wasm"] });
});

type Ev = { type: string; at: number; audio?: Float32Array; speechMs?: number };
/** Runs audio through Silero and Turns, as the bridge does. `bargeFrom` (s) switches to talking-over mode. */
async function listen(x: Float32Array, bargeFrom?: number) {
  const det = new B.Silero(ort, session), t = new B.Turns();
  const evs: Ev[] = [], ps: number[] = [];
  for (let i = 0, k = 0; i + SF <= x.length; i += SF, k++) {
    if (bargeFrom !== undefined && k === Math.round((bargeFrom * 1000) / SF_MS)) t.setMode("barge");
    const f = x.slice(i, i + SF);
    const p = await det.prob(f);
    ps.push(p);
    for (const e of t.push(f, p)) evs.push({ ...e, at: ((k + 1) * SF_MS) / 1000 });
  }
  return { evs, ps, kinds: evs.map(e => e.type) };
}
/** Where speech ends in a clean clip (s): the last 20 ms louder than -50 dBFS. */
function speechEnd(x: Float32Array) {
  for (let i = x.length - 320; i >= 0; i -= 320) {
    let s = 0;
    for (let j = i; j < i + 320; j++) s += x[j]! * x[j]!;
    if (10 * Math.log10(s / 320 + 1e-12) > -50) return (i + 320) / RATE;
  }
  return 0;
}

describe("Silero VAD in a noisy room", () => {
  test("steady fan noise never opens or holds a turn (brown and pink, -30 and -24 dBFS, 10 s)", async () => {
    for (const x of [brown(10, -30), brown(10, -24, 5), pink(10, -30), pink(10, -24, 6)]) {
      const { evs, ps } = await listen(x);
      expect(evs).toEqual([]);
      expect(Math.max(...ps)).toBeLessThan(0.5);
    }
  });

  test("a cough doesn't open a turn, alone or three in a row, nor does a door", async () => {
    expect((await listen(overlay(brown(3, -30, 9), cough(-10), 0.5))).evs).toEqual([]);
    const coughs = overlay(overlay(overlay(pink(4, -30, 10), cough(-8, 11), 0.3), cough(-10, 12), 1.0), cough(-9, 13), 1.9);
    expect((await listen(coughs)).evs).toEqual([]);
    expect((await listen(overlay(brown(3, -30, 14), door(-4), 0.5))).evs).toEqual([]);
  });

  for (const name of ["todo", "faster", "yes"]) {
    test(`"${name}" over fan noise: one turn, ending about 1 s after the words, with all of them in it`, async () => {
      const words = await speech(name);
      const end = 0.5 + speechEnd(words);
      const x = overlay(brown(words.length / RATE + 3, -30, 20), words, 0.5);
      const { evs, kinds } = await listen(x);
      expect(kinds).toEqual(["start", "turn"]);
      const turn = evs[1]!;
      expect(turn.at - end).toBeGreaterThanOrEqual(0.9);
      expect(turn.at - end).toBeLessThanOrEqual(1.25);
      expect(turn.speechMs!).toBeGreaterThanOrEqual(300);
      // The audio sent covers the words: from before the first to after the last.
      expect(turn.audio!.length / RATE).toBeGreaterThanOrEqual(speechEnd(words) - 0.25);
    });
  }

  test("cough, then speech, then the fan keeps running: one turn, for the speech, ending on time", async () => {
    const words = await speech("faster");
    const x = overlay(overlay(pink(9, -30, 30), cough(-8, 31), 0.4), words, 2.0);
    const { evs, kinds } = await listen(x);
    expect(kinds).toEqual(["start", "turn"]);
    expect(evs[0]!.at).toBeGreaterThan(2.0);                       // the cough didn't start it
    expect(evs[1]!.at - (2.0 + speechEnd(words))).toBeLessThanOrEqual(1.25);
  });

  test("talking over a reply interrupts; fan noise and a cough during the reply don't", async () => {
    const words = await speech("todo", -18);
    const { evs } = await listen(overlay(brown(words.length / RATE + 4, -30, 40), words, 1.5), 0.5);
    const barge = evs.find(e => e.type === "barge");
    expect(barge).toBeDefined();
    expect(barge!.at).toBeGreaterThan(1.5);
    expect(barge!.at).toBeLessThan(2.3);
    expect(evs.filter(e => e.type === "turn")).toHaveLength(1);
    expect((await listen(overlay(brown(5, -30, 41), cough(-6, 42), 2), 0.5)).evs).toEqual([]);
  });

  test("Kokoro speech is clearly speech: most frames during the words score high", async () => {
    const words = await speech("todo");
    const { ps } = await listen(seq(silence(0.3), words, silence(0.5)));
    const during = ps.slice(Math.round(300 / SF_MS) + 3, Math.round((300 + speechEnd(words) * 1000) / SF_MS) - 3);
    expect(during.filter(p => p >= 0.5).length / during.length).toBeGreaterThan(0.5);
  });
});
