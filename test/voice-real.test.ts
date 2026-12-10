// One real round trip through the voice routes with the box's own models: Kokoro makes a
// question, /api/voice/stt hears it (speech to text), /api/voice/reply answers it (the LLM), and
// /api/voice/speak says the first sentence (Kokoro). Skipped unless HUB_STT_URL, HUB_LLM_URL and
// HUB_TTS_URL are set and the models answer.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app";
import { openDb, Subscriptions } from "../src/db";
import { generateVapidKeys, loadVapid } from "../src/push/vapid";
import { localAi } from "../src/localai";
import { createVoice, defaultDirs, registerVoice } from "../src/voice/index";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const B = require(join(import.meta.dir, "..", "src", "voice", "web", "voice-bridge.js"));

const ai = localAi();
const probe = createVoice({ log: () => {} });
const health = ai.voice ? await probe.route(new Request("http://127.0.0.1/api/voice/health")).then(r => r!.json()).catch(() => ({ ok: false })) : { ok: false };
const up = health.ok === true;

describe("voice: real round trip (local models)", () => {
  test.skipIf(!up)("speech -> text -> reply -> speech", async () => {
    const dir = mkdtempSync(join(tmpdir(), "voice-real-"));
    try {
      const app = createApp({
        store: new Subscriptions(openDb(":memory:")), vapid: await loadVapid(await generateVapidKeys(), "https://argos.example.ts.net"),
        fetcher: async () => new Response(null, { status: 201 }), publicDir: join(import.meta.dir, "..", "public"), boxName: "Argos", log: () => {},
      });
      registerVoice(app, { reviewDir: dir, log: () => {} });
      const post = (path: string, body: Uint8Array | object) => app.handle(new Request(`http://127.0.0.1:11500${path}`, {
        method: "POST",
        headers: { "Sec-Fetch-Site": "same-origin", "Content-Type": body instanceof Uint8Array ? "audio/wav" : "application/json" },
        body: body instanceof Uint8Array ? body : JSON.stringify(body),
      }));

      // The question, in an American Kokoro voice, as the bridge would send it: 16 kHz mono WAV.
      const keyFile = defaultDirs().keyFile;
      const key = keyFile ? (await Bun.file(keyFile).text()).split("\n").map(l => l.trim()).find(l => l && !l.startsWith("#")) : null;
      const q = await fetch(`${ai.ttsUrl}/v1/audio/speech`, {
        method: "POST", headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), "Content-Type": "application/json" },
        body: JSON.stringify({ input: "When is my essay due?", voice: "am_michael", response_format: "wav" }),
      });
      const wav = B.decodeWav(new Uint8Array(await q.arrayBuffer()));
      const speech = new B.Resampler(wav.rate, 16000).push(wav.samples);

      const stt = await post("/api/voice/stt", B.encodeWav(speech, 16000));
      expect(stt.status).toBe(200);
      const { text } = await stt.json();
      expect(text.toLowerCase()).toContain("essay");

      const reply = await post("/api/voice/reply", {
        agent: { id: "test", name: "Test", persona: "You are a test agent in a personal assistant app." },
        context: "Sample data: the FSII essay is due Friday at 23:59.", history: [], text,
      });
      expect(reply.status).toBe(200);
      let full = "", done = false;
      await B.readEvents(reply.body, (name: string, d: { text?: string }) => { if (name === "delta") full += d.text; if (name === "done") done = true; });
      expect(done).toBe(true);
      expect(full.toLowerCase()).toContain("friday");

      const first = new B.SentenceSplitter().push(full + " ")[0] ?? full;
      const audio = await post("/api/voice/speak", { text: B.speakable(first) });
      expect(audio.status).toBe(200);
      const out = B.decodeWav(new Uint8Array(await audio.arrayBuffer()));
      expect(out.rate).toBe(24000);
      expect(out.samples.length / out.rate).toBeGreaterThan(0.3);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60_000);
});
