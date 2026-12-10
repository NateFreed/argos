// End-to-end latency through a running hub, with real speech to text, LLM and Kokoro:
//   Kokoro makes the "user's" speech -> /api/voice/stt -> /api/voice/reply (streamed) -> /api/voice/speak
// and times end of speech -> first audio the way the bridge does it (first sentence spoken as
// soon as it is complete). The bridge waits ~1.0 s of silence before sending a turn; that is added.
//
//   bun test/voice-e2e.ts [http://127.0.0.1:11530] [runs]
// Not part of `bun test` (it needs the local models: HUB_TTS_URL and HUB_LLM_KEY_FILE if they use a key,
// the same settings as the hub). Prints no transcript text unless VERBOSE=1.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { localAi } from "../src/localai";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const B = require(join(import.meta.dir, "..", "src", "voice", "web", "voice-bridge.js"));

const base = process.argv[2] || "http://127.0.0.1:11530";
const runs = Number(process.argv[3] || 3);
const verbose = process.env.VERBOSE === "1";
const ENDPOINTING_MS = B.TUNING.endSilenceMs;

const ai = localAi();
if (!ai.voice) { console.error("Set HUB_STT_URL, HUB_LLM_URL and HUB_TTS_URL (as for the hub) to run this."); process.exit(2); }
const key = ai.keyFile ? readFileSync(ai.keyFile, "utf8").split("\n").map(l => l.trim()).find(l => l && !l.startsWith("#")) ?? null : null;
const auth: Record<string, string> = key ? { Authorization: `Bearer ${key}` } : {};

const QUESTIONS = [
  "What do I have due this week?",
  "When is my seminar today, and who teaches it?",
  "Should I ask Professor Hale for the extension?",
  "What's on my calendar this afternoon?",
];
const agent = {
  id: "voice-test", name: "Test", sector: "test",
  persona: "You are the Test agent in the owner's app on their own computer. You are friendly, quick and plain-spoken, and you know only the sample day in the screen context.",
};
const context = [
  "Screen: the voice test page.",
  "Sample day, Tuesday:",
  "- 10:00 FSII seminar (Prof. Hale), room 204.",
  "- 13:30 Coffee with Sam at Mill Street.",
  "- Due Friday 23:59: FSII essay, 2,000 words, on Burke and Paine. About half drafted.",
  "- Due Thursday: Statistics problem set 6.",
  '- Unread: Prof. Hale, "Essay extension", says he can give until Monday if asked before Thursday.',
].join("\n");

const headers = { "Sec-Fetch-Site": "same-origin" };

/** The user's turn: Kokoro (an American voice, not George) at 24 kHz -> 16 kHz WAV, with the
    bridge's 300 ms pre-roll and 300 ms tail of quiet around it. */
async function userTurn(text: string): Promise<Uint8Array> {
  const r = await fetch(`${ai.ttsUrl}/v1/audio/speech`, {
    method: "POST", headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ input: text, voice: "am_michael", response_format: "wav" }),
  });
  if (!r.ok) throw new Error(`kokoro ${r.status}`);
  const wav = B.decodeWav(new Uint8Array(await r.arrayBuffer()));
  const rs = new B.Resampler(wav.rate, 16000);
  const speech = rs.push(wav.samples);
  const quiet = (ms: number) => Float32Array.from({ length: (16000 * ms) / 1000 }, () => (Math.random() - 0.5) * 0.0006);
  return B.encodeWav(B.concat([quiet(300), speech, quiet(300)]), 16000);
}

async function once(question: string) {
  const wav = await userTurn(question);
  const t0 = performance.now(); // the bridge sends the turn here, ENDPOINTING_MS after the last word
  const stt = await fetch(`${base}/api/voice/stt`, { method: "POST", headers: { ...headers, "Content-Type": "audio/wav" }, body: wav });
  if (!stt.ok) throw new Error(`stt ${stt.status}`);
  const { text } = await stt.json() as { text: string };
  const tHeard = performance.now();

  const reply = await fetch(`${base}/api/voice/reply`, {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" },
    // As the bridge sends it from a page with onAction: all four tools, the default speed.
    body: JSON.stringify({ agent, context, history: [], text, tools: ["add_task", "set_speech_rate", "note_request", "ask_claude"], rate: 1.1 }),
  });
  if (!reply.ok) throw new Error(`reply ${reply.status}`);
  const splitter = new B.SentenceSplitter();
  let full = "", tFirstText = 0, tFirstSentence = 0, firstAudio: Promise<number> | null = null, sentences = 0;
  const speak = (s: string) => fetch(`${base}/api/voice/speak`, {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ text: B.speakable(s), speed: 1.1 }),
  }).then(async r => { if (!r.ok) throw new Error(`speak ${r.status}`); await r.arrayBuffer(); return performance.now(); });
  const onSentence = (s: string) => { sentences++; if (!firstAudio) { tFirstSentence = performance.now(); firstAudio = speak(s); } };
  await B.readEvents(reply.body, (name: string, data: { text?: string; error?: string }) => {
    if (name === "delta" && data.text) {
      if (!tFirstText) tFirstText = performance.now();
      full += data.text;
      for (const s of splitter.push(data.text)) onSentence(s);
    }
    if (name === "error") throw new Error(`reply error ${data.error}`);
  });
  const tDone = performance.now();
  for (const s of splitter.flush()) onSentence(s);
  const tFirstAudio = await firstAudio!;
  const ms = (a: number, b: number) => Math.round(a - b);
  return {
    heard: text, reply: full, sentences,
    sttMs: ms(tHeard, t0), firstTextMs: ms(tFirstText, tHeard), firstSentenceMs: ms(tFirstSentence, tHeard),
    ttsMs: ms(tFirstAudio, tFirstSentence), replyDoneMs: ms(tDone, tHeard),
    sentToFirstAudioMs: ms(tFirstAudio, t0),
    endOfSpeechToFirstAudioMs: ms(tFirstAudio, t0) + ENDPOINTING_MS,
  };
}

const results = [];
for (let i = 0; i < runs; i++) {
  const q = QUESTIONS[i % QUESTIONS.length]!;
  const r = await once(q);
  results.push(r);
  const { heard, reply, ...times } = r;
  console.log(`run ${i + 1}:`, JSON.stringify(times));
  if (verbose) console.log(`  said: ${q}\n  heard: ${heard}\n  reply: ${reply}`);
  else console.log(`  heard matches what was said: ${heard.toLowerCase().replace(/[^a-z ]/g, "") === q.toLowerCase().replace(/[^a-z ]/g, "")}`);
}
const med = (k: keyof (typeof results)[number]) => {
  const v = results.map(r => r[k] as number).sort((a, b) => a - b);
  return v[Math.floor(v.length / 2)];
};
console.log("median:", JSON.stringify({
  endOfSpeechToFirstAudioMs: med("endOfSpeechToFirstAudioMs"), sentToFirstAudioMs: med("sentToFirstAudioMs"),
  sttMs: med("sttMs"), firstSentenceMs: med("firstSentenceMs"), ttsMs: med("ttsMs"),
}));
