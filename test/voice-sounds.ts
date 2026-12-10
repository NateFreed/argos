// Sounds for testing the voice detector: room noise (brown, pink), a cough, a door, and helpers
// to mix them with speech at set levels. Everything is seeded, so tests repeat exactly.
// The speech itself comes from test/fixtures/voice/*.wav (Kokoro, 16 kHz mono).
import { join } from "node:path";

export const RATE = 16000;

/** A small seeded generator (mulberry32). */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function rmsDb(x: Float32Array) {
  let s = 0;
  for (let i = 0; i < x.length; i++) s += x[i] * x[i];
  return 10 * Math.log10(s / Math.max(1, x.length) + 1e-12);
}

/** Scales x in place so its RMS is `db` dBFS. */
export function setLevel(x: Float32Array, db: number) {
  const g = Math.pow(10, (db - rmsDb(x)) / 20);
  for (let i = 0; i < x.length; i++) x[i] *= g;
  return x;
}

/** Brown (red) noise, like a fan or air handler: most of its energy is low. */
export function brown(seconds: number, db: number, seed = 1) {
  const r = rng(seed), n = Math.round(seconds * RATE), x = new Float32Array(n);
  let v = 0;
  for (let i = 0; i < n; i++) { v = 0.995 * v + (r() * 2 - 1) * 0.1; x[i] = v; }
  return setLevel(x, db);
}

/** Pink noise (Paul Kellet's filter), like a louder, hissier fan. */
export function pink(seconds: number, db: number, seed = 2) {
  const r = rng(seed), n = Math.round(seconds * RATE), x = new Float32Array(n);
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < n; i++) {
    const w = r() * 2 - 1;
    b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759; b2 = 0.969 * b2 + w * 0.153852;
    b3 = 0.8665 * b3 + w * 0.3104856; b4 = 0.55 * b4 + w * 0.5329522; b5 = -0.7616 * b5 - w * 0.016898;
    x[i] = b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362; b6 = w * 0.115926;
  }
  return setLevel(x, db);
}

/** A cough: a sharp, noisy burst with a short rough buzz under it, about 0.35 s, peaking near `peakDb`. */
export function cough(peakDb = -12, seed = 3) {
  const r = rng(seed), n = Math.round(0.35 * RATE), x = new Float32Array(n);
  let lp = 0, bp = 0;
  for (let i = 0; i < n; i++) {
    const t = i / RATE;
    const env = Math.min(1, t / 0.008) * Math.exp(-t / 0.09);
    const w = r() * 2 - 1;
    lp += 0.35 * (w - lp);            // a crude band-pass: low-pass minus a slower low-pass
    bp += 0.04 * (w - bp);
    const buzz = t < 0.12 ? 0.5 * Math.sign(Math.sin(2 * Math.PI * 140 * t)) * (0.6 + 0.4 * r()) : 0;
    x[i] = env * ((lp - bp) * 2.2 + buzz * 0.35);
  }
  let peak = 0;
  for (const v of x) peak = Math.max(peak, Math.abs(v));
  const g = Math.pow(10, peakDb / 20) / (peak || 1);
  for (let i = 0; i < n; i++) x[i] *= g;
  return x;
}

/** A door closing: a thump and a short ringing decay. */
export function door(peakDb = -6, seed = 4) {
  const r = rng(seed), n = Math.round(0.4 * RATE), x = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / RATE;
    x[i] = Math.exp(-t / 0.05) * (0.7 * Math.sin(2 * Math.PI * 70 * t) + 0.3 * Math.sin(2 * Math.PI * 190 * t)) + Math.exp(-t / 0.006) * (r() * 2 - 1);
  }
  let peak = 0;
  for (const v of x) peak = Math.max(peak, Math.abs(v));
  const g = Math.pow(10, peakDb / 20) / (peak || 1);
  for (let i = 0; i < n; i++) x[i] *= g;
  return x;
}

export const silence = (seconds: number) => new Float32Array(Math.round(seconds * RATE));

/** Lays clips end to end. */
export function seq(...parts: Float32Array[]) {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Float32Array(n);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/** Adds `b` into a copy of `a` starting at `atSeconds` (b is cut at a's end). */
export function overlay(a: Float32Array, b: Float32Array, atSeconds = 0) {
  const out = new Float32Array(a);
  const at = Math.round(atSeconds * RATE);
  for (let i = 0; i < b.length && at + i < out.length; i++) out[at + i] += b[i];
  return out;
}

/** A Kokoro fixture as float samples, scaled so its speech sits at about `db` dBFS RMS. */
export async function speech(name: string, db = -22) {
  const bytes = new Uint8Array(await Bun.file(join(import.meta.dir, "fixtures", "voice", name + ".wav")).arrayBuffer());
  const dv = new DataView(bytes.buffer);
  let off = 12, data = -1, len = 0;
  while (off + 8 <= bytes.length) {
    const id = String.fromCharCode(...bytes.subarray(off, off + 4)), size = dv.getUint32(off + 4, true);
    if (id === "data") { data = off + 8; len = size; break; }
    off += 8 + size + (size & 1);
  }
  const x = new Float32Array(len >> 1);
  for (let i = 0; i < x.length; i++) x[i] = dv.getInt16(data + i * 2, true) / 32768;
  // Level by the louder half of the frames, so leading and trailing silence don't count.
  const frames: number[] = [];
  for (let i = 0; i + 320 <= x.length; i += 320) frames.push(rmsDb(x.subarray(i, i + 320)));
  frames.sort((p, q) => q - p);
  const active = frames.slice(0, Math.max(1, frames.length >> 1));
  const level = 10 * Math.log10(active.reduce((s, d) => s + Math.pow(10, d / 10), 0) / active.length);
  const g = Math.pow(10, (db - level) / 20);
  for (let i = 0; i < x.length; i++) x[i] *= g;
  return x;
}

/** 16 kHz mono 16-bit WAV bytes. */
export function wav(x: Float32Array) {
  const b = new ArrayBuffer(44 + x.length * 2), v = new DataView(b);
  const s = (o: number, t: string) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
  s(0, "RIFF"); v.setUint32(4, 36 + x.length * 2, true); s(8, "WAVE"); s(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, RATE, true); v.setUint32(28, RATE * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  s(36, "data"); v.setUint32(40, x.length * 2, true);
  for (let i = 0; i < x.length; i++) v.setInt16(44 + i * 2, Math.max(-32768, Math.min(32767, Math.round(x[i] * 32767))), true);
  return new Uint8Array(b);
}
