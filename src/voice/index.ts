// The voice module: the real voice loop for the review prototypes (design/shared/voice-bridge.md).
//
//   GET  /api/voice/health   { ok, configured, stt, llm, tts }: voice-bridge.js sets NucVoice.available from ok;
//                            configured:false means voice isn't set up on this box (it needs HUB_STT_URL, HUB_LLM_URL
//                            and HUB_TTS_URL); a POST below whose service isn't set answers 503 voice_off
//   POST /api/voice/stt      16 kHz mono WAV in -> { text } (Whisper's phantom lines removed)
//   POST /api/voice/reply    { agent, context, history, text, tools?, rate?, steps? } -> server-sent events:
//                              delta {text, by?}   the reply as it is written (by:'claude' for Claude's answer)
//                              tool {call, result?} a tool call; with no result, the bridge runs it and
//                                                   posts again with steps: [...earlier, {call, result}]
//                              claude {state}      'asking' | 'answered' | 'failed' (ask_claude);
//                                                   'direct' when the owner is talking to Claude itself (a Builder
//                                                   thread): no hand-off, so the bridge says nothing first
//                              done {pending?}     the end; pending: the bridge has tools to run
//                              error {error}
//   POST /api/voice/warm     { agent, context, history, tools?, rate? } -> 202: the local model reads the system prompt
//                            while the owner is still talking, so the first reply only reads their words
//   POST /api/voice/speak    { text, voice?, speed? } -> WAV for one sentence (the hub's voice by default:
//                            "narrator" when HUB_NARRATOR_URL is set, with Kokoro bm_george if the narrator is down)
//   GET  /api/voice/requests { requests }: what the owner asked the builders for by voice (note_request)
//   POST /api/voice/test-picks  one pick from the blind voice test (/review/voices.html); see test-picks.ts
//   GET  /api/voice/test-picks?build= { picks }: those picks, newest first
//   GET  /review/...         the prototypes (outside git) plus voice-bridge.js, voice-test.html, vendor/
//
// Wiring (server.ts): registerVoice(app, { db }). Every route has the hub's same-origin access check.
// Nothing the user says or hears is logged: only sizes, timings, tool names, models and status.

import type { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import { checkVoicePost, readBody, readJsonBody, sameOriginOnly, type Refusal } from "./access";
import { loudness, parseWav } from "./audio";
import { filterTranscript } from "./filter";
import { ClaudeError, claudeCli, CLAUDE_MODELS, type ClaudeAsk, type ClaudeRun } from "./claude";

export type LeadAnswer = { ok: true; text: string } | { ok: false; error: string; reason: "blocked" | "busy" | "timeout" | "failed" };
import { localAi } from "../localai";
import { buildMessages, clip, LIMITS } from "./prompt";
import { voiceRequests } from "./requests";
import { clientKind, parseTestPick, voiceTestPicks } from "./test-picks";
import { serveReview } from "./review";
import { chat, health, keyFrom, KOKORO_VOICE, NARRATOR, ServiceError, speak, transcribe, warm, type Fetch, type Services } from "./services";
import { checkArgs, clampRate, normalizeSteps, offeredTools, PAGE_TOOLS, RATE, today, toolSpecs, type Step, type ToolCall, type ToolResult } from "./tools";

export { filterTranscript } from "./filter";

/** The largest request the hub must accept: about 60 s of 16 kHz 16-bit mono WAV. */
export const VOICE_MAX_BODY = 2 * 1024 * 1024 + 1024;
const MAX_REPLY_BODY = 64 * 1024;
const MAX_SPEAK_BODY = 8 * 1024;
const MAX_PICK_BODY = 4 * 1024;
const MAX_SENTENCE = 600;
const NEAR_SILENT_MS = 200;
const HEALTH_TTL_MS = 5000;
const PING_MS = 5000;
const BUSY = { stt: 3, reply: 3, speak: 6, claude: 1 };
const MAX_STEPS = 6;        // tool calls in one turn, counting the bridge's; then the model must just talk
const MAX_ROUNDS = 3;       // model calls in one request
const WARM_WAIT_MS = 6000;  // how long a reply waits for a warm-up still in flight

/** The model saying it did or is doing something a tool does ("I've sent that to the builders",
    "I'm asking Claude now", "I'll add it"). When no tool ran in the turn, it gets one more round
    to actually do it or take it back, so what the owner hears stays true. */
export const ACTION_CLAIM = new RegExp(
  "\\b(?:I(?:'ve| have)|I(?:'ll| will)|I'm|I am|let me|I just|I)\\s+(?:now\\s+|just\\s+|already\\s+|also\\s+|go ahead and\\s+)?" +
  "(?:sent|send|sending|forwarded|forward|forwarding|pass(?:ed|ing)? (?:it|that|this|them) (?:on|along)|ask(?:ed|ing)? (?:claude|him|the builders)|added|add|adding|saved|save|saving|created|create|creating|reached out|reach out|reaching out|let (?:the builders|claude|them) know|flagged|flag|flagging)\\b",
  "i");
const CLAIM_NUDGE = "(A note from the app, not from the owner: you just said you did or are doing something, but you called no tool, so nothing happened. If the owner asked for it and a tool does it, call that tool now and then confirm in a few words. If no tool does it, or it was already done in an earlier turn, say so in one short sentence.)";
const WAV_TYPES = ["audio/wav", "audio/x-wav", "audio/wave", "audio/vnd.wave"];

export type VoiceOptions = {
  reviewDir?: string;
  webDir?: string;
  /** The services, each null when not set up. Not given: from the environment (src/localai.ts). */
  /** One key file for the LLM, TTS and narrator (tests; the old shared local key). Not given: each
      service's own key from the environment. */
  keyFile?: string | null;
  whisperUrl?: string | null;
  llmUrl?: string | null;
  ttsUrl?: string | null;
  /** The narrator voice's server; the voice "narrator" needs it (HUB_NARRATOR_URL). */
  narratorUrl?: string | null;
  model?: string;
  /** The default voice: "narrator" or the TTS server's (HUB_TTS_VOICE, else bm_george). */
  voice?: string;
  fetch?: Fetch;
  log?: (m: string) => void;
  now?: () => number;
  /** The hub's database, for voice_requests (an in-memory one if not given). */
  db?: Database;
  /** ask_claude's runner (the real one runs Claude Code, HUB_CLAUDE_BIN or `claude` on PATH). */
  claude?: ClaudeRun;
  /** ask_claude for a voice agent that belongs to a sector lead (server.ts: Secretary and Study):
      that lead answers with its own tools (mail, calendar, tasks). null: use the bare runner above. */
  leadClaude?: (sector: string, q: ClaudeAsk, signal: AbortSignal) => Promise<LeadAnswer> | null;
  /** Voice on a thread whose agent is Claude itself (server.ts: Builder projects): the owner's words go
      straight to that agent and its answer is read aloud; the local model isn't used. null: not such a
      thread, so the local model answers as usual. */
  agentClaude?: (thread: string, text: string, signal: AbortSignal) => Promise<LeadAnswer> | null;
  /** True for a thread agentClaude answers (server.ts: every Builder thread). The local model has no
      part in those, so it doesn't warm up for them either. */
  claudeThread?: (thread: string) => boolean;
  /** The sectors leadClaude answers for, so the voice agent is told what Claude can do there. */
  leadSectors?: readonly string[];
  /** Where note_request sends a change request besides voice_requests (server.ts: the hub's own
      project in Builder, through the board). Not given: it is only saved here. */
  sendRequest?: (text: string, agentName: string) => { ok: true; id?: number } | { ok: false; reason: string };
  /** The date the agent is told (tests). */
  date?: () => Date;
};

type HubApp = { handle: (req: Request) => Response | Promise<Response> };

const BASE_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { ...BASE_HEADERS, "Content-Type": "application/json; charset=utf-8" } });
const refuse = (r: Refusal) => json({ error: r.error }, r.status);

function serviceFailure(e: unknown): Response {
  if (e instanceof ServiceError) return json({ error: `${e.service}_unavailable` }, e.status === 400 ? 400 : e.status === 504 ? 504 : 502);
  throw e;
}

export function defaultDirs(env: Record<string, string | undefined> = process.env) {
  const home = env.HOME || homedir();
  return {
    reviewDir: env.HUB_REVIEW_DIR || join(env.XDG_DATA_HOME || join(home, ".local", "share"), "argos", "review"),
    /** HUB_LLM_KEY_FILE (or the old LOCAL_AI_KEY_FILE), or null. */
    keyFile: localAi(env).keyFile,
  };
}

export function createVoice(opts: VoiceOptions = {}) {
  const dirs = defaultDirs();
  const reviewDir = opts.reviewDir ?? dirs.reviewDir;
  const webDir = opts.webDir ?? join(import.meta.dir, "web");
  const log = opts.log ?? console.log;
  const now = opts.now ?? (() => performance.now());
  const ai = localAi();
  // A keyFile given in the options is shared by the LLM, TTS and narrator; otherwise each has its own.
  const shared = opts.keyFile !== undefined ? (opts.keyFile ? { file: opts.keyFile } : null) : undefined;
  const sources = shared !== undefined ? { llm: shared, stt: null, tts: shared, narrator: shared } : ai.keys;
  const svc: Services = {
    whisperUrl: opts.whisperUrl !== undefined ? opts.whisperUrl : ai.sttUrl,
    llmUrl: opts.llmUrl !== undefined ? opts.llmUrl : ai.llmUrl,
    ttsUrl: opts.ttsUrl !== undefined ? opts.ttsUrl : ai.ttsUrl,
    narratorUrl: opts.narratorUrl !== undefined ? opts.narratorUrl : ai.narratorUrl,
    model: opts.model ?? ai.llmModel,
    sttModel: opts.whisperUrl !== undefined ? null : ai.sttModel,
    ttsModel: opts.ttsUrl !== undefined ? null : ai.ttsModel,
    voice: opts.voice ?? ai.ttsVoice ?? KOKORO_VOICE,
    fallbackVoice: ai.ttsVoice && ai.ttsVoice !== NARRATOR ? ai.ttsVoice : KOKORO_VOICE,
    keys: { llm: keyFrom(sources.llm), stt: keyFrom(sources.stt), tts: keyFrom(sources.tts), narrator: keyFrom(sources.narrator) },
    keyRequired: { llm: !!sources.llm, stt: !!sources.stt, tts: !!sources.tts, narrator: !!sources.narrator },
    fetch: opts.fetch ?? ((url, init) => fetch(url, init)),
    log,
  };
  const busy = { stt: 0, reply: 0, speak: 0, claude: 0, warm: 0 };
  let warming: Promise<unknown> | null = null;   // a warm-up in flight: a reply waits for it to reuse its slot
  const requests = voiceRequests(opts.db);
  const testPicks = voiceTestPicks(opts.db);
  const runClaude = opts.claude ?? claudeCli();
  const date = opts.date ?? (() => new Date());
  let healthCache: { at: number; value: Promise<Record<string, boolean>> } | null = null;
  /** Voice needs all three services set up. */
  const configured = () => !!(svc.whisperUrl && svc.llmUrl && svc.ttsUrl);

  /** Does ask_claude reach a sector lead (with mail, calendar and tasks) for this voice agent? */
  function hasLead(agent: unknown): boolean {
    const sector = agent && typeof agent === "object" ? (agent as { sector?: unknown }).sector : undefined;
    return !!opts.leadClaude && typeof sector === "string" && (opts.leadSectors ?? []).includes(sector);
  }

  async function routeHealth(req: Request) {
    const bad = sameOriginOnly(req);
    if (bad) return refuse(bad);
    if (!configured()) return json({ ok: false, configured: false, stt: false, llm: false, tts: false });
    if (!healthCache || now() - healthCache.at > HEALTH_TTL_MS) healthCache = { at: now(), value: health(svc) };
    const h = await healthCache.value;
    return json({ ok: h.stt && h.llm && h.tts, configured: true, ...h });
  }

  async function routeStt(req: Request) {
    const bad = checkVoicePost(req, WAV_TYPES, VOICE_MAX_BODY);
    if (bad) return refuse(bad);
    const body = await readBody(req, VOICE_MAX_BODY);
    if (body === "too_large") return json({ error: "too_large" }, 413);
    const wav = parseWav(body);
    if (!wav) return json({ error: "not_wav" }, 400);
    if (wav.rate !== 16000 || wav.channels !== 1) return json({ error: "need_16k_mono" }, 400);
    const level = loudness(wav.samples, wav.rate);
    if (level.activeMs < NEAR_SILENT_MS) return json({ text: "", dropped: "silence" });
    if (busy.stt >= BUSY.stt) return json({ error: "busy" }, 429);
    busy.stt++;
    const t0 = now();
    try {
      const raw = await transcribe(svc, body, req.signal);
      const out = filterTranscript(raw, { activeMs: level.activeMs });
      log(`voice stt: ${(level.durationMs / 1000).toFixed(1)} s of audio -> ${out.text.length} chars${out.dropped ? ` (dropped: ${out.dropped})` : ""} in ${Math.round(now() - t0)} ms`);
      return json(out.dropped ? { text: "", dropped: out.dropped } : { text: out.text });
    } catch (e) { return serviceFailure(e); }
    finally { busy.stt--; }
  }

  async function routeReply(req: Request) {
    const bad = checkVoicePost(req, ["application/json"], MAX_REPLY_BODY);
    if (bad) return refuse(bad);
    const body = await readJsonBody(req, MAX_REPLY_BODY);
    if (body === "too_large") return json({ error: "too_large" }, 413);
    if (!body) return json({ error: "bad_json" }, 400);
    const text = clip(body.text, LIMITS.text);
    if (!text) return json({ error: "text_missing" }, 400);
    if (busy.reply >= BUSY.reply) return json({ error: "busy" }, 429);
    const agent = (body.agent && typeof body.agent === "object" ? body.agent : {}) as { id?: unknown; name?: unknown };
    const agentId = clip(agent.id, 30).replace(/[^\w-]/g, "") || "?";
    const agentName = clip(agent.name, LIMITS.name) || agentId;
    const sector = typeof (agent as { sector?: unknown }).sector === "string" && /^[a-z]{1,20}$/.test((agent as { sector: string }).sector) ? (agent as { sector: string }).sector : "";
    const context = typeof body.context === "string" ? body.context : "";
    const tools = offeredTools(body.tools);
    const day = today(date());
    const setup = { tools, rate: clampRate(body.rate) ?? RATE.normal, today: day, lead: hasLead(body.agent) };
    const steps: Step[] = normalizeSteps(body.steps, MAX_STEPS);

    busy.reply++;
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, req.signal]);
    const enc = new TextEncoder();
    let closed = false, released = false;
    const release = () => { if (!released) { released = true; busy.reply--; } };
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        const send = (s: string) => { if (!closed) try { c.enqueue(enc.encode(s)); } catch { closed = true; } };
        const event = (name: string, data: unknown) => send(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
        const finish = () => { clearInterval(ping); release(); if (!closed) { closed = true; try { c.close(); } catch {} } };
        send(": reply\n\n"); // headers and a first byte out now, so the page knows the hub has it
        const ping = setInterval(() => send(": ping\n\n"), PING_MS);
        void (async () => {
          const t0 = now();
          let first = 0, chars = 0, rounds = 0, pending = false;
          const used: string[] = [];
          let recheck: { said: string; note: string } | undefined, rechecked = false;
          try {
            // A thread whose agent is Claude (a Builder project): The owner talks to that Claude directly.
            const direct = !steps.length && opts.agentClaude && typeof agent.id === "string" ? opts.agentClaude(clip(agent.id, 120), text, signal) : null;
            if (direct) {
              // Not "asking": nothing hands the owner over to Claude here, they are already talking to it.
              event("claude", { state: "direct" });
              const r = await direct;
              if (signal.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
              if (r.ok) {
                first = now() - t0; chars = r.text.length;
                event("delta", { text: r.text, by: "claude" });
                event("claude", { state: "answered", model: "agent" });
              } else {
                const say = r.reason === "failed" ? "Claude couldn't answer that just now. Your message is in the thread." : r.error;
                chars = say.length;
                event("claude", { state: "failed" });
                event("delta", { text: say });
              }
              event("done", {});
              log(`voice reply (${agentId}): Claude ${r.ok ? "answered" : r.reason} in ${Math.round(now() - t0)} ms`);
              return;
            }
            // A reply that starts while its warm-up is still reading the prompt waits for it, then
            // reuses that slot, instead of reading the whole prompt again alongside it.
            if (warming) await Promise.race([warming, Bun.sleep(WARM_WAIT_MS)]);
            for (;;) {
              const offer = steps.length >= MAX_STEPS || rounds + 1 >= MAX_ROUNDS ? [] : toolSpecs(tools, { rate: setup.rate, todayIso: day.iso });
              const messages = buildMessages({ agent: body.agent, context, history: body.history, text, setup, steps, recheck });
              const calls: { id: string; name: string; args: string }[] = [];
              rounds++;
              let said = "", gap = chars > 0;   // a later round's words follow the earlier ones after a space
              for await (const piece of chat(svc, messages, signal, offer)) {
                if ("text" in piece) {
                  if (!first) first = now() - t0;
                  chars += piece.text.length;
                  said += piece.text;
                  event("delta", { text: gap ? " " + piece.text.replace(/^\s+/, "") : piece.text });
                  gap = false;
                } else calls.push(piece.call);
              }
              if (!calls.length) {
                // It said it did something, but nothing ran: one more round to do it or take it back.
                if (!rechecked && !used.length && offer.length && ACTION_CLAIM.test(said)) {
                  rechecked = true;
                  recheck = { said, note: CLAIM_NUDGE };
                  continue;
                }
                break;
              }
              recheck = undefined;
              const waiting: ToolCall[] = [];
              let answered = false;
              for (const raw of calls) {
                used.push(raw.name.replace(/[^\w]/g, "").slice(0, 30));
                const checked = (tools as string[]).includes(raw.name)
                  ? checkArgs(raw.name, raw.args, day.iso)
                  : { ok: false as const, reason: `${clip(raw.name, 40)} isn't available here` };
                const call: ToolCall = { id: raw.id, name: raw.name, args: checked.ok ? checked.args : {} };
                if (!checked.ok) {
                  const result = { ok: false, reason: checked.reason };
                  steps.push({ call, result });
                  event("tool", { call, result });
                } else if (PAGE_TOOLS.has(call.name as never)) {
                  waiting.push(call);
                  event("tool", { call });
                } else if (call.name === "note_request") {
                  const saved = requests.add(String(call.args.text), agentName);
                  let result: ToolResult = { ok: true };
                  if (opts.sendRequest) {
                    try { const sent = opts.sendRequest(String(call.args.text), agentName); result = sent.ok ? { ok: true } : { ok: false, reason: sent.reason }; }
                    catch (e) { result = { ok: false, reason: `it couldn't be sent to the builders (${clip((e as Error).message, 80)})` }; }
                  }
                  call.args = { ...call.args, id: saved.id };
                  steps.push({ call, result });
                  event("tool", { call, result });
                } else if (call.name === "ask_claude") {
                  const result = await askClaude(call, context, signal, event, sector);
                  steps.push({ call, result });
                  if (result.ok) answered = true;
                }
              }
              if (answered) break;                                  // Claude's answer is the reply
              if (waiting.length) { pending = true; break; }        // the bridge runs these and posts again
              if (rounds >= MAX_ROUNDS) break;
            }
            event("done", pending ? { pending: true } : {});
            log(`voice reply (${agentId}): first text in ${Math.round(first)} ms, ${chars} chars in ${Math.round(now() - t0)} ms` +
              (used.length ? `; tools: ${used.join(", ")}` : "") + (rechecked ? "; rechecked a claim" : "") + (pending ? " (bridge runs tools)" : ""));
          } catch (e) {
            if (signal.aborted) log(`voice reply (${agentId}): stopped by the page after ${Math.round(now() - t0)} ms`);
            else {
              log(`voice reply (${agentId}): failed: ${e instanceof ServiceError ? e.message : (e as Error).name}`);
              event("error", { error: e instanceof ServiceError ? `${e.service}_unavailable` : "reply_failed" });
            }
          } finally { finish(); }
        })();
      },
      cancel() { closed = true; stop.abort(); release(); },
    });
    return new Response(stream, {
      headers: { ...BASE_HEADERS, "Content-Type": "text/event-stream; charset=utf-8", "X-Accel-Buffering": "no" },
    });
  }

  /** Runs ask_claude, streaming the answer as delta {by:'claude'}. Only the model and timing are logged. */
  async function askClaude(call: ToolCall, context: string, signal: AbortSignal, event: (n: string, d: unknown) => void, sector = ""): Promise<ToolResult> {
    const depth = call.args.depth === "deep" ? "deep" : "quick";
    const model = CLAUDE_MODELS[depth];
    const ask: ClaudeAsk = { question: String(call.args.question), context: clip(context, LIMITS.context), depth };
    const viaLead = sector && opts.leadClaude ? opts.leadClaude(sector, ask, signal) : null;
    event("claude", { state: "asking", depth });
    if (viaLead) {
      // The sector's lead answers with its tools; its answer comes whole, when the run ends.
      const t0 = now();
      const r = await viaLead;
      if (signal.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      if (r.ok) {
        event("delta", { text: r.text, by: "claude" });
        event("claude", { state: "answered", model });
        log(`voice claude: ${sector} lead (${model}) answered in ${Math.round(now() - t0)} ms`);
        return { ok: true };
      }
      log(`voice claude: ${sector} lead (${model}) ${r.reason} after ${Math.round(now() - t0)} ms`);
      event("claude", { state: "failed" });
      return {
        ok: false,
        reason: r.reason === "blocked" || r.reason === "busy" ? r.error
          : r.reason === "timeout" ? "Claude didn't finish within 3 minutes" : "Claude couldn't answer just now",
      };
    }
    if (busy.claude >= BUSY.claude) {
      event("claude", { state: "failed" });
      return { ok: false, reason: "Claude is already answering another question" };
    }
    busy.claude++;
    const t0 = now();
    let first = 0, chars = 0;
    try {
      for await (const piece of runClaude(ask, signal)) {
        if (!first) first = now() - t0;
        chars += piece.length;
        event("delta", { text: piece, by: "claude" });
      }
      if (signal.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      if (!chars) throw new ClaudeError("failed", "empty answer");
      event("claude", { state: "answered", model });
      log(`voice claude: ${model} answered in ${Math.round(now() - t0)} ms (first text ${Math.round(first)} ms)`);
      return { ok: true };
    } catch (e) {
      if (signal.aborted) throw e;
      const why = e instanceof ClaudeError ? e.reason : "failed";
      log(`voice claude: ${model} ${why} after ${Math.round(now() - t0)} ms`);
      event("claude", { state: "failed" });
      return {
        ok: false,
        reason: why === "timeout" ? "Claude didn't answer within 90 seconds"
          : why === "unavailable" ? "Claude Code isn't set up on this box"
          : chars ? "Claude's answer was cut off" : "Claude couldn't answer just now",
      };
    } finally { busy.claude--; }
  }

  async function routeWarm(req: Request) {
    const bad = checkVoicePost(req, ["application/json"], MAX_REPLY_BODY);
    if (bad) return refuse(bad);
    const body = await readJsonBody(req, MAX_REPLY_BODY);
    if (body === "too_large") return json({ error: "too_large" }, 413);
    if (!body) return json({ error: "bad_json" }, 400);
    if (busy.warm >= 1) return json({ warming: false }, 202);
    const agentId = body.agent && typeof body.agent === "object" ? (body.agent as { id?: unknown }).id : null;
    if (typeof agentId === "string" && opts.claudeThread?.(clip(agentId, 120))) return json({ warming: false }, 202);
    const tools = offeredTools(body.tools);
    const day = today(date());
    const setup = { tools, rate: clampRate(body.rate) ?? RATE.normal, today: day, lead: hasLead(body.agent) };
    // The same messages a reply would have, up to the owner's words (an empty turn stands in for them).
    const messages = buildMessages({ agent: body.agent, context: typeof body.context === "string" ? body.context : "", history: body.history, text: "", setup });
    const specs = toolSpecs(tools, { rate: setup.rate, todayIso: day.iso });
    busy.warm++;
    const t0 = now();
    const w: Promise<unknown> = warm(svc, messages, specs)
      .then(() => log(`voice warm: ${Math.round(now() - t0)} ms`), () => log(`voice warm: failed after ${Math.round(now() - t0)} ms`))
      .finally(() => { busy.warm--; if (warming === w) warming = null; });
    warming = w;
    return json({ warming: true }, 202);
  }

  function routeRequests(req: Request) {
    const bad = sameOriginOnly(req);
    if (bad) return refuse(bad);
    return json({ requests: requests.list(50) });
  }

  async function routeTestPick(req: Request) {
    const bad = checkVoicePost(req, ["application/json"], MAX_PICK_BODY);
    if (bad) return refuse(bad);
    const body = await readJsonBody(req, MAX_PICK_BODY);
    if (body === "too_large") return json({ error: "too_large" }, 413);
    if (!body) return json({ error: "bad_json" }, 400);
    const p = parseTestPick(body);
    if ("error" in p) return json({ error: p.error }, 400);
    if (!testPicks.save(p, clientKind(req.headers.get("user-agent")), date())) return json({ error: "full" }, 507);
    return json({ ok: true });
  }

  function routeTestPicks(req: Request) {
    const bad = sameOriginOnly(req);
    if (bad) return refuse(bad);
    const build = new URL(req.url).searchParams.get("build");
    if (build !== null && !/^\d{14}$/.test(build)) return json({ error: "bad_build" }, 400);
    return json({ picks: testPicks.list(build ?? undefined) });
  }

  async function routeSpeak(req: Request) {
    const bad = checkVoicePost(req, ["application/json"], MAX_SPEAK_BODY);
    if (bad) return refuse(bad);
    const body = await readJsonBody(req, MAX_SPEAK_BODY);
    if (body === "too_large") return json({ error: "too_large" }, 413);
    if (!body) return json({ error: "bad_json" }, 400);
    const text = clip(body.text, 100_000);
    if (!text || !/[\p{L}\p{N}]/u.test(text)) return json({ error: "text_missing" }, 400);
    if (text.length > MAX_SENTENCE) return json({ error: "too_long" }, 413);
    const voice = body.voice === undefined || body.voice === null || body.voice === "" ? svc.voice : body.voice;
    // "narrator", a Kokoro voice (bm_george, or a blend like af_bella+af_sky) or a hosted API's (alloy).
    if (typeof voice !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.+-]{0,47}$/.test(voice)) return json({ error: "bad_voice" }, 400);
    const speed = body.speed === undefined || body.speed === null ? undefined : Number(body.speed);
    if (speed !== undefined && !(speed >= 0.5 && speed <= 2)) return json({ error: "bad_speed" }, 400);
    if (busy.speak >= BUSY.speak) return json({ error: "busy" }, 429);
    busy.speak++;
    const t0 = now();
    try {
      const wav = await speak(svc, text, voice, req.signal, speed);
      log(`voice speak: ${text.length} chars${speed ? ` at ${speed}x` : ""} -> ${wav.byteLength} bytes in ${Math.round(now() - t0)} ms`);
      return new Response(wav, { headers: { ...BASE_HEADERS, "Content-Type": "audio/wav" } });
    } catch (e) { return serviceFailure(e); }
    finally { busy.speak--; }
  }

  async function route(req: Request): Promise<Response | null> {
    const path = new URL(req.url).pathname;
    if (path === "/review" || path.startsWith("/review/")) return serveReview(req, path, { reviewDir, webDir });
    if (!path.startsWith("/api/voice/")) return null;
    try {
      if (path === "/api/voice/health" && req.method === "GET") return await routeHealth(req);
      if (path === "/api/voice/requests" && req.method === "GET") return routeRequests(req);
      if (path === "/api/voice/test-picks" && req.method === "GET") return routeTestPicks(req);
      if (req.method === "POST") {
        // Each route needs its own service: speak (briefs read aloud) works with only text to speech set up.
        const needs = path === "/api/voice/stt" ? svc.whisperUrl : path === "/api/voice/speak" ? svc.ttsUrl
          : path === "/api/voice/reply" || path === "/api/voice/warm" ? svc.llmUrl : "-";
        if (!needs) return json({ error: "voice_off" }, 503);
        if (path === "/api/voice/stt") return await routeStt(req);
        if (path === "/api/voice/reply") return await routeReply(req);
        if (path === "/api/voice/speak") return await routeSpeak(req);
        if (path === "/api/voice/warm") return await routeWarm(req);
        if (path === "/api/voice/test-picks") return await routeTestPick(req);
      }
    } catch (e) {
      if ((e as Error).name === "AbortError") return json({ error: "aborted" }, 499);
      throw e;
    }
    return json({ error: "not_found" }, 404);
  }

  return { route, services: svc, requests, testPicks, configured };
}

/** Adds the voice routes and /review/ in front of the hub's own (same pattern as registerCalendar).
    Pass the hub's db so voice requests are kept. */
export function registerVoice(app: HubApp, opts: VoiceOptions = {}) {
  const voice = createVoice(opts);
  const inner = app.handle;
  app.handle = async (req: Request) => (await voice.route(req)) ?? inner(req);
  return voice;
}
