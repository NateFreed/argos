// Clients for the AI services (see src/localai.ts for the settings): OpenAI-compatible speech to text
// (/v1/audio/transcriptions), chat (/v1/chat/completions) and text to speech (/v1/audio/speech, e.g.
// Kokoro), plus an optional narrator voice server. Local servers on the box are the default; hosted
// ones work the same way. Each URL is null when that service isn't set up. Each service's key is only
// ever sent to that service's URL. Neither keys nor any text or audio are logged.

import { existsSync, readFileSync } from "node:fs";
import { isLocalUrl, type KeySource, type ServiceId } from "../localai";
import type { ChatMessage } from "./prompt";
import { LIMITS } from "./prompt";
import { boostWav } from "./audio";

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
export type ServiceName = "stt" | "llm" | "tts";

export type Services = {
  whisperUrl: string | null;
  llmUrl: string | null;
  ttsUrl: string | null;
  /** The narrator voice's server. Not set: Kokoro only. */
  narratorUrl?: string | null;
  /** The LLM's model name. */
  model: string;
  /** Sent as `model` to speech to text / text to speech when set. */
  sttModel?: string | null;
  ttsModel?: string | null;
  /** The default voice: "narrator" or the TTS server's voice name. */
  voice: string;
  /** The TTS voice that covers for the narrator (default Kokoro's bm_george). */
  fallbackVoice?: string;
  /** Each service's bearer token, or null for none. */
  keys: Record<ServiceId, () => string | null>;
  /** The services with a key set up: there, a missing key (an unreadable file) means it can't be used. */
  keyRequired: Record<ServiceId, boolean>;
  fetch: Fetch;
  /** Told when the narrator fails and Kokoro speaks instead (never with the text). */
  log?: (m: string) => void;
};

/** The narrator's name as a voice; every other voice name is the TTS server's. */
export const NARRATOR = "narrator";
/** Kokoro's voice, for when the narrator can't answer. */
export const KOKORO_VOICE = "bm_george";
/** The speed setting (0.8 to 1.4, 1.1 by default) was made for Kokoro. The narrator's own pace is the
    one its server was tuned for, so the default setting plays it at that pace and the setting moves it from there. */
const NARRATOR_PACE = 1.1;

export class ServiceError extends Error {
  constructor(public service: ServiceName, public status: number, message: string) { super(message); }
}

/** The first non-comment line of the key file, or null. Read again until it is found. */
export function keyReader(file: string): () => string | null {
  let key: string | null = null;
  return () => {
    if (key) return key;
    try {
      if (!existsSync(file)) return null;
      key = readFileSync(file, "utf8").split("\n").map(l => l.trim()).find(l => l && !l.startsWith("#")) ?? null;
    } catch { key = null; }
    return key;
  };
}

/** A key reader for a KeySource (null: no key). */
export function keyFrom(src: KeySource | null): () => string | null {
  if (!src) return () => null;
  if ("value" in src) return () => src.value;
  return keyReader(src.file);
}

/** The Authorization header for one service: its own key, never another's. */
function auth(s: Services, id: ServiceId): Record<string, string> {
  const k = s.keys[id]();
  if (!k) {
    if (s.keyRequired[id]) throw new ServiceError(id === "narrator" ? "tts" : id, 503, `no API key for ${id}`);
    return {};
  }
  return { Authorization: `Bearer ${k}` };
}
const keyOk = (s: Services, id: ServiceId) => !s.keyRequired[id] || !!s.keys[id]();
/** llama.cpp's extra fields (no thinking, prompt cache) only for a server on the box or the LAN. */
const localExtras = (s: Services) => !!s.llmUrl && isLocalUrl(s.llmUrl);

/** The service's URL, or a 503 ServiceError when it isn't set up. */
function need(service: ServiceName, url: string | null | undefined): string {
  if (!url) throw new ServiceError(service, 503, `${service} is not set up`);
  return url;
}

const withTimeout = (signal: AbortSignal | undefined, ms: number) =>
  signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);

async function call(service: ServiceName, f: () => Promise<Response>): Promise<Response> {
  let res: Response;
  try { res = await f(); } catch (e) {
    if ((e as Error).name === "AbortError") throw e; // the page went away or talked over the reply
    throw new ServiceError(service, (e as Error).name === "TimeoutError" ? 504 : 502, `${service} unreachable`);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new ServiceError(service, res.status >= 500 || res.status === 401 ? 502 : 400, `${service} answered ${res.status}`);
  }
  return res;
}

/** Speech to text: a 16 kHz mono WAV in, the raw transcript out (filter it with filterTranscript). */
export async function transcribe(s: Services, wav: Uint8Array, signal?: AbortSignal): Promise<string> {
  const form = new FormData();
  form.append("file", new Blob([wav], { type: "audio/wav" }), "turn.wav");
  form.append("response_format", "json");
  form.append("language", "en");
  form.append("temperature", "0");
  if (s.sttModel) form.append("model", s.sttModel);
  const url = need("stt", s.whisperUrl);
  const headers = auth(s, "stt");
  const res = await call("stt", () => s.fetch(`${url}/v1/audio/transcriptions`, { method: "POST", headers, body: form, signal: withTimeout(signal, 30_000) }));
  const data = await res.json().catch(() => null) as { text?: unknown } | null;
  if (!data || typeof data.text !== "string") throw new ServiceError("stt", 502, "stt gave no text");
  return data.text;
}

export type ChatPiece = { text: string } | { call: { id: string; name: string; args: string } };

/** The local model's reply, streamed: yields text pieces as they are written, then any tool calls once
    they are complete. Thinking stays off. */
export async function* chat(s: Services, messages: ChatMessage[], signal?: AbortSignal, tools?: object[]): AsyncGenerator<ChatPiece> {
  const res = await call("llm", () => s.fetch(`${need("llm", s.llmUrl)}/v1/chat/completions`, {
    method: "POST",
    headers: { ...auth(s, "llm"), "Content-Type": "application/json" },
    body: JSON.stringify({
      model: s.model, messages, stream: true,
      max_tokens: LIMITS.maxTokens, temperature: 0.7, top_p: 0.95,
      ...(localExtras(s) ? { chat_template_kwargs: { enable_thinking: false } } : {}),
      ...(tools && tools.length ? { tools, tool_choice: "auto", parallel_tool_calls: true } : {}),
    }),
    signal: withTimeout(signal, 90_000),
  }));
  if (!res.body) throw new ServiceError("llm", 502, "llm gave no stream");
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  const calls: { id: string; name: string; args: string }[] = [];
  let buf = "";
  type Delta = { content?: unknown; tool_calls?: { index?: number; id?: unknown; function?: { name?: unknown; arguments?: unknown } }[] };
  try {
    read: for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") break read;
        let msg: { choices?: { delta?: Delta }[]; error?: unknown };
        try { msg = JSON.parse(data); } catch { continue; }
        if (msg.error) throw new ServiceError("llm", 502, "llm stream error");
        const delta = msg.choices?.[0]?.delta;
        // Only the answer itself; any reasoning_content is never passed on.
        if (typeof delta?.content === "string" && delta.content) yield { text: delta.content };
        for (const t of delta?.tool_calls ?? []) {
          const i = typeof t.index === "number" && t.index >= 0 && t.index < 8 ? t.index : calls.length;
          const c = (calls[i] ??= { id: "", name: "", args: "" });
          if (typeof t.id === "string" && t.id) c.id = t.id;
          if (typeof t.function?.name === "string") c.name += t.function.name;
          if (typeof t.function?.arguments === "string") c.args += t.function.arguments;
        }
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  for (const [i, c] of calls.entries()) {
    if (c && c.name) yield { call: { id: c.id.replace(/[^\w-]/g, "").slice(0, 64) || `call_${i}`, name: c.name, args: c.args } };
  }
}

/** Reads a prompt into one of the local model's slots without answering, so the next request that starts
    the same way (the same system prompt, tools and history) only reads what is new. */
export async function warm(s: Services, messages: ChatMessage[], tools?: object[], signal?: AbortSignal): Promise<void> {
  if (!localExtras(s)) return;   // a hosted API has no slot to warm, and would bill for it
  const res = await call("llm", () => s.fetch(`${need("llm", s.llmUrl)}/v1/chat/completions`, {
    method: "POST",
    headers: { ...auth(s, "llm"), "Content-Type": "application/json" },
    body: JSON.stringify({
      model: s.model, messages, stream: false, max_tokens: 1, cache_prompt: true,
      chat_template_kwargs: { enable_thinking: false },
      // The same tool settings as a reply, so the prompt is read exactly as a reply will read it.
      ...(tools && tools.length ? { tools, tool_choice: "auto", parallel_tool_calls: true } : {}),
    }),
    signal: withTimeout(signal, 30_000),
  }));
  await res.body?.cancel().catch(() => {});
}

async function tts(s: Services, id: "tts" | "narrator", url: string, text: string, voice: string, speed: number | undefined, signal?: AbortSignal) {
  const headers = auth(s, id);
  const model = id === "tts" && s.ttsModel ? { model: s.ttsModel } : {};
  const res = await call("tts", () => s.fetch(`${url}/v1/audio/speech`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ ...model, input: text, voice, response_format: "wav", ...(speed ? { speed } : {}) }),
    signal: withTimeout(signal, 30_000),
  }));
  return new Uint8Array(await res.arrayBuffer());
}

/** Text to speech for one sentence: WAV bytes (24 kHz mono 16-bit). The narrator voice comes from its
    own server; if that is down or fails, Kokoro says the sentence instead, so speech never stops. */
export async function speak(s: Services, text: string, voice: string, signal?: AbortSignal, speed?: number): Promise<Uint8Array> {
  if (voice === NARRATOR) {
    if (s.narratorUrl) {
      try {
        const pace = speed ? Math.min(2, Math.max(0.5, Math.round(speed / NARRATOR_PACE * 100) / 100)) : undefined;
        return boostWav(await tts(s, "narrator", s.narratorUrl, text, NARRATOR, pace, signal));
      } catch (e) {
        if ((e as Error).name === "AbortError") throw e;   // talked over: nothing more to say
        s.log?.(`voice speak: the narrator failed (${(e as Error).message}), the TTS voice says it instead`);
      }
    }
    voice = s.fallbackVoice || KOKORO_VOICE;
  }
  // Both voices come out quieter than speech should, especially on an iPhone: raise each sentence to a
  // steady speech level with a limiter.
  return boostWav(await tts(s, "tts", need("tts", s.ttsUrl), text, voice, speed, signal));
}

/** Whether each service answers: its /health route (llama-server, Kokoro-FastAPI, most Whisper
    servers), or, where there is none (a 4xx), the OpenAI-style /v1/models with the service's key
    (Ollama, vLLM, hosted APIs). A service that isn't set up is false. */
export async function health(s: Services): Promise<Record<ServiceName, boolean>> {
  const get = async (url: string, headers: Record<string, string> = {}): Promise<number> => {
    try {
      const r = await s.fetch(url, { headers, signal: AbortSignal.timeout(2000) });
      await r.body?.cancel().catch(() => {});
      return r.status;
    } catch { return 0; }
  };
  const ok = (status: number) => status >= 200 && status < 300;
  const up = async (root: string | null | undefined, id: ServiceId) => {
    if (!root || !keyOk(s, id)) return false;
    const h = await get(`${root}/health`);
    if (h < 400 || h >= 500) return ok(h);
    let headers: Record<string, string>;
    try { headers = auth(s, id); } catch { return false; }
    return ok(await get(`${root}/v1/models`, headers));
  };
  const [stt, llm, kokoro, narrator] = await Promise.all([up(s.whisperUrl, "stt"), up(s.llmUrl, "llm"),
    up(s.ttsUrl, "tts"), up(s.narratorUrl, "narrator")]);
  return { stt, llm, tts: kokoro || narrator };
}
