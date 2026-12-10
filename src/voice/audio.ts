// WAV parsing and loudness, for /api/voice/stt. The bridge sends 16 kHz mono 16-bit PCM WAV.

export type Wav = { rate: number; channels: number; bits: number; format: number; samples: Int16Array };

const ascii = (b: Uint8Array, at: number) => String.fromCharCode(b[at]!, b[at + 1]!, b[at + 2]!, b[at + 3]!);

/** Parses a RIFF/WAVE file with 16-bit PCM data. Returns null for anything else. */
export function parseWav(bytes: Uint8Array): Wav | null {
  if (bytes.byteLength < 44 || ascii(bytes, 0) !== "RIFF" || ascii(bytes, 8) !== "WAVE") return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let fmt: Omit<Wav, "samples"> | null = null;
  let at = 12;
  while (at + 8 <= bytes.byteLength) {
    const id = ascii(bytes, at);
    let size = view.getUint32(at + 4, true);
    const start = at + 8;
    if (id === "fmt " && size >= 16 && start + 16 <= bytes.byteLength) {
      fmt = {
        format: view.getUint16(start, true), channels: view.getUint16(start + 2, true),
        rate: view.getUint32(start + 4, true), bits: view.getUint16(start + 14, true),
      };
    } else if (id === "data") {
      if (!fmt || fmt.format !== 1 || fmt.bits !== 16) return null;
      size = Math.min(size, bytes.byteLength - start) & ~1; // streaming writers put 0xFFFFFFFF here
      return { ...fmt, samples: new Int16Array(bytes.slice(start, start + size).buffer) };
    }
    at = start + size + (size & 1);
  }
  return null;
}

/** Writes 16-bit PCM mono WAV (used by the tests and the latency script). */
export function wavBytes(samples: Int16Array, rate: number): Uint8Array {
  const out = new Uint8Array(44 + samples.byteLength);
  const v = new DataView(out.buffer);
  const put = (at: number, s: string) => { for (let i = 0; i < 4; i++) out[at + i] = s.charCodeAt(i); };
  put(0, "RIFF"); v.setUint32(4, 36 + samples.byteLength, true); put(8, "WAVE");
  put(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  put(36, "data"); v.setUint32(40, samples.byteLength, true);
  out.set(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength), 44);
  return out;
}

/** How much of the clip is above a fixed level (20 ms frames), and its loudest frame. */
export function loudness(samples: Int16Array, rate: number, activeDb = -50) {
  const frame = Math.max(1, Math.round(rate / 50));
  let active = 0, peakDb = -100;
  for (let i = 0; i + frame <= samples.length; i += frame) {
    let sum = 0;
    for (let j = i; j < i + frame; j++) { const x = samples[j]! / 32768; sum += x * x; }
    const db = 10 * Math.log10(sum / frame + 1e-10);
    if (db > activeDb) active++;
    if (db > peakDb) peakDb = db;
  }
  return { durationMs: Math.round((samples.length / rate) * 1000), activeMs: active * 20, peakDb: Math.round(peakDb * 10) / 10 };
}

/**
 * Makes speech louder without clipping: gains the clip so its speech level (RMS of the frames
 * above -45 dBFS) reaches `targetDb`, then a soft limiter keeps every sample under `ceilingDb`.
 * Kokoro's own output is quiet (about -22 dBFS RMS, -8 peak), and iPhone play-and-record sessions
 * turn it down further. Gain is capped at `maxGainDb` so noise or near-silence isn't blown up.
 * Returns the WAV unchanged if it isn't 16-bit PCM.
 */
export function boostWav(bytes: Uint8Array, targetDb = -13, ceilingDb = -1, maxGainDb = 14): Uint8Array {
  const wav = parseWav(bytes);
  if (!wav || !wav.samples.length) return bytes;
  const x = wav.samples;
  const frame = Math.max(1, Math.round(wav.rate / 50));
  let sum = 0, n = 0;
  for (let i = 0; i + frame <= x.length; i += frame) {
    let s = 0;
    for (let j = i; j < i + frame; j++) { const v = x[j]! / 32768; s += v * v; }
    if (10 * Math.log10(s / frame + 1e-10) > -45) { sum += s; n += frame; }
  }
  if (!n) return bytes;
  const rmsDb = 10 * Math.log10(sum / n + 1e-10);
  const gain = 10 ** (Math.min(maxGainDb, Math.max(0, targetDb - rmsDb)) / 20);
  const ceil = 10 ** (ceilingDb / 20);
  const knee = ceil * 0.6; // below this the signal is only scaled; above it is bent smoothly toward the ceiling
  const out = new Int16Array(x.length);
  for (let i = 0; i < x.length; i++) {
    let v = (x[i]! / 32768) * gain;
    const a = Math.abs(v);
    if (a > knee) v = Math.sign(v) * (knee + (ceil - knee) * Math.tanh((a - knee) / (ceil - knee)));
    out[i] = Math.round(v * 32767);
  }
  return wavBytes(out, wav.rate);
}
