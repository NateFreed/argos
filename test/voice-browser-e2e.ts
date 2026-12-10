// The whole loop in a real browser: headless Chrome with a fake microphone that plays speech
// made by Kokoro, on /review/voice-test.html of a running hub. It taps Talk and records what the
// page sees (states, heard text, replies, latency, end reason).
//
//   bun test/voice-browser-e2e.ts [http://127.0.0.1:11530] [plain|barge|study]
//     plain: a question, a long pause, then "stop"   -> expect heard, reply, speaking, stop-word
//     barge: a question, then talking over the reply  -> expect an interruption, the new question answered
//     study: the same as plain, on the Study prototype (study.html), started the way its voice button does
//     ask:   NucVoice.ask (the typed composer) with context and history as functions
//     noisy: fan noise (-30 dBFS) all through, a cough, a question, "stop": one turn, ending on time
//     tools: "add a to-do ...", then "talk a bit faster": the page's onAction runs both
//     claude: "ask Claude ..." (spends the owner's subscription: run it by hand, once)
// It wraps NucVoice.start to record every callback the page gets, so it works on any prototype.
// Needs google-chrome-stable and the local models (HUB_TTS_URL, HUB_LLM_KEY_FILE as for the hub).
// Output is muted. Not part of `bun test`.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localAi } from "../src/localai";
import { brown, cough } from "./voice-sounds";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const B = require(join(import.meta.dir, "..", "src", "voice", "web", "voice-bridge.js"));
const base = process.argv[2] || "http://127.0.0.1:11530";
const scenario = process.argv[3] || "plain";
const ai = localAi();
if (!ai.voice) { console.error("Set HUB_STT_URL, HUB_LLM_URL and HUB_TTS_URL (as for the hub) to run this."); process.exit(2); }
const key = ai.keyFile ? readFileSync(ai.keyFile, "utf8").split("\n").map(l => l.trim()).find(l => l && !l.startsWith("#")) ?? null : null;

const RATE = 48000;
async function say(text: string): Promise<Float32Array> {
  const r = await fetch(`${ai.ttsUrl}/v1/audio/speech`, {
    method: "POST", headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), "Content-Type": "application/json" },
    body: JSON.stringify({ input: text, voice: "am_michael", response_format: "wav" }),
  });
  const wav = B.decodeWav(new Uint8Array(await r.arrayBuffer()));
  return new B.Resampler(wav.rate, RATE).push(wav.samples).map((x: number) => x * 0.8);
}
const quiet = (s: number) => Float32Array.from({ length: RATE * s }, () => (Math.random() - 0.5) * 0.002);
const up = (x: Float32Array) => new B.Resampler(16000, RATE).push(x) as Float32Array;
/** Adds fan noise under everything (16 kHz noise, upsampled). */
function withFan(x: Float32Array, db = -30) {
  const fan = up(brown(x.length / RATE + 1, db, 77));
  return x.map((v, i) => v + (fan[i] ?? 0));
}

const PAGES: Record<string, [string, string]> = {
  plain: ["voice-test.html", "document.getElementById('talk').click()"],
  barge: ["voice-test.html", "document.getElementById('talk').click()"],
  study: ["study.html", "openSheet({mode:'explain',ag:'tu',voice:true})"],
  // The typed path: NucVoice.ask with context and history given as functions.
  noisy: ["voice-test.html", "document.getElementById('talk').click()"],
  tools: ["voice-test.html", "document.getElementById('talk').click()"],
  claude: ["voice-test.html", "document.getElementById('talk').click()"],
  ask: ["voice-test.html", "NucVoice.ask({ agent: { id: 'ask-test', name: 'Test', persona: 'You are a test agent.' }, context: () => 'Sample data: the FSII essay is due Friday at 23:59.', history: () => [{ role: 'user', text: 'Hi.' }, { role: 'assistant', text: 'Hello.' }], text: 'When is the essay due?' }).then(t => { note('reply', { text: t }); note('end', { reason: 'ask done' }); }, e => note('end', { reason: 'ask failed: ' + e.message }))"],
};
const [page, startExpr] = PAGES[scenario]!;
const parts = scenario === "barge"
  ? [quiet(1), await say("Tell me everything about my week, day by day, in detail."), quiet(6.5),
     await say("Actually, just tell me when the seminar is."), quiet(12), await say("Stop."), quiet(8)]
  : scenario === "noisy"
  ? [withFan(B.concat([quiet(1), up(cough(-10)), quiet(1.5), await say("What do I have due this week?"), quiet(14), await say("Stop."), quiet(8)]))]
  : scenario === "tools"
  ? [quiet(1), await say("Add a to-do to email Professor Hale about the extension, for tomorrow."), quiet(14),
     await say("Can you talk a bit faster?"), quiet(12), await say("Stop."), quiet(8)]
  : scenario === "claude"
  ? [quiet(1), await say("Ask Claude what two plus two is. Keep it short."), quiet(40), await say("Stop."), quiet(8)]
  : scenario === "study"
  ? [quiet(2), await say("What should I work on first today?"), quiet(16), await say("Stop."), quiet(8)]
  : [quiet(1), await say("What do I have due this week?"), quiet(14), await say("Stop."), quiet(8)];
const dir = mkdtempSync(join(tmpdir(), "voice-e2e-"));
const wavFile = join(dir, "mic.wav");
writeFileSync(wavFile, B.encodeWav(B.concat(parts), RATE));

const port = 9333 + Math.floor(Math.random() * 500);
const chrome = Bun.spawn(["google-chrome-stable", "--headless=new", "--no-first-run", "--no-default-browser-check",
  `--user-data-dir=${join(dir, "profile")}`, "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
  `--use-file-for-fake-audio-capture=${wavFile}`, "--autoplay-policy=no-user-gesture-required", "--mute-audio",
  `--remote-debugging-port=${port}`, "about:blank"], { stdout: "ignore", stderr: "ignore" });

try {
  let target: { webSocketDebuggerUrl: string } | null = null;
  for (let i = 0; i < 50 && !target; i++) {
    await Bun.sleep(200);
    try { target = await (await fetch(`http://127.0.0.1:${port}/json/new?${base}/review/${page}`, { method: "PUT" })).json(); } catch {}
  }
  if (!target) throw new Error("chrome didn't start");
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise(r => ws.addEventListener("open", r, { once: true }));
  let id = 0;
  const pending = new Map<number, (v: unknown) => void>();
  ws.addEventListener("message", e => { const m = JSON.parse(String(e.data)); if (m.id && pending.has(m.id)) { pending.get(m.id)!(m.result); pending.delete(m.id); } });
  const cdp = (method: string, params: object = {}) => new Promise<any>(r => { pending.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
  const evaluate = async (expression: string) => (await cdp("Runtime.evaluate", { expression, returnByValue: true, userGesture: true, awaitPromise: true }))?.result?.value;

  // A headless tab starts in the background; the bridge ends a session when its page is hidden.
  await cdp("Page.bringToFront");
  await cdp("Emulation.setFocusEmulationEnabled", { enabled: true });
  console.log("visibility:", await evaluate("document.visibilityState"));
  for (let i = 0; i < 50; i++) { if (await evaluate("!!(window.NucVoice && NucVoice.available)")) break; await Bun.sleep(200); }
  if (!(await evaluate("NucVoice.available"))) throw new Error("NucVoice never became available");
  await evaluate(`(() => {
    const log = window.__e2e = [];
    const note = (type, d) => log.push(Object.assign({ t: performance.now(), type }, d || {}));
    const start = NucVoice.start;
    NucVoice.start = (o) => {
      const h = typeof o.history === 'function' ? o.history() : o.history || [];
      note('start', { agent: o.agent && o.agent.id, context: typeof o.context, contextChars: String(typeof o.context === 'function' ? o.context() : o.context || '').length, history: h.length });
      const w = Object.assign({}, o);
      for (const k of ['onState', 'onHeard', 'onReply', 'onError', 'onEnd', 'onMetrics', 'onInterrupt', 'onAction', 'onEscalate']) {
        const f = o[k];
        w[k] = (...a) => {
          if (k === 'onState') note('state', { state: a[0] });
          else if (k === 'onHeard') note('heard', { text: a[0] });
          else if (k === 'onReply') { if (a[1]) note('reply', { text: a[0], by: a[2] && a[2].by }); else if (!log.some(e => e.type === 'first-text' && e.n === log.filter(x => x.type === 'heard').length)) note('first-text', { n: log.filter(x => x.type === 'heard').length }); }
          else if (k === 'onError') note('error', { message: a[0] });
          else if (k === 'onEnd') note('end', { reason: a[0] });
          else if (k === 'onMetrics') note('metrics', a[0]);
          else if (k === 'onInterrupt') note('interrupted');
          else if (k === 'onAction') note('action', a[0]);
          else if (k === 'onEscalate') note('escalate', { state: a[0] });
          return f && f(...a);
        };
      }
      return start(w);
    };
    ${startExpr};
    return true;
  })()`);
  const t0 = Date.now();
  let log: any[] = [];
  while (Date.now() - t0 < (scenario === "claude" ? 150_000 : 90_000)) {
    await Bun.sleep(500);
    log = await evaluate("window.__e2e") || [];
    if (log.some(e => e.type === "end")) break;
  }
  const start = log[0]?.t ?? 0;
  for (const e of log) {
    const { t, type, ...rest } = e;
    console.log(`${String(((t - start) / 1000).toFixed(2)).padStart(6)} s  ${type}${Object.keys(rest).length ? " " + JSON.stringify(rest) : ""}`);
  }
  ws.close();
} finally {
  chrome.kill();
  await chrome.exited;
  rmSync(dir, { recursive: true, force: true });
}
