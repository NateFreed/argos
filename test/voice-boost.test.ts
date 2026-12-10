import { expect, test } from "bun:test";
import { boostWav, parseWav, wavBytes } from "../src/voice/audio";

const tone = (amp: number) => wavBytes(Int16Array.from({ length: 24000 }, (_, i) => Math.round(Math.sin(i / 5) * amp * 32767)), 24000);
const stats = (b: Uint8Array) => {
  const s = parseWav(b)!.samples; let pk = 0, sum = 0;
  for (const v of s) { pk = Math.max(pk, Math.abs(v)); sum += v * v; }
  return { peak: pk / 32768, rms: Math.sqrt(sum / s.length) / 32768 };
};

test("quiet speech is raised and never passes the ceiling", () => {
  const before = stats(tone(0.1)), after = stats(boostWav(tone(0.1)));
  expect(after.rms).toBeGreaterThan(before.rms * 2);
  expect(after.peak).toBeLessThanOrEqual(10 ** (-1 / 20) + 0.001);
});
test("silence and non-WAV data pass through", () => {
  const silent = tone(0);
  expect(boostWav(silent)).toBe(silent);
  const junk = new Uint8Array([1, 2, 3]);
  expect(boostWav(junk)).toBe(junk);
});
