// The AI services behind voice, briefs and other small text jobs, all from the environment. The
// documented default is local models on the box itself (an OpenAI-compatible server running Gemma,
// a Whisper server, Kokoro), but each one can be any OpenAI-compatible service, local or cloud.
// A service whose URL is blank is off. See docs/models.md for recipes.
//
//   HUB_LLM_URL       OpenAI-compatible chat server: http://127.0.0.1:11501, .../v1 or .../v1/chat/completions
//   HUB_LLM_MODEL     the model name sent with each request
//   HUB_LLM_KEY       bearer token, or HUB_LLM_KEY_FILE: a file whose first non-comment line is the token
//   HUB_STT_URL       OpenAI-compatible POST /v1/audio/transcriptions (whisper.cpp server, faster-whisper, OpenAI, Groq)
//   HUB_STT_MODEL     sent as `model` when set (whisper-1, whisper-large-v3, ...)
//   HUB_STT_KEY       bearer token, or HUB_STT_KEY_FILE
//   HUB_TTS_URL       OpenAI-compatible POST /v1/audio/speech (Kokoro-FastAPI, OpenAI, ...)
//   HUB_TTS_MODEL     sent as `model` when set (kokoro, tts-1, gpt-4o-mini-tts, ...)
//   HUB_TTS_VOICE     the default voice (bm_george for Kokoro, alloy for OpenAI, ...). Old name: HUB_VOICE
//   HUB_TTS_KEY       bearer token, or HUB_TTS_KEY_FILE
//   HUB_NARRATOR_URL  optional second speech server for the voice "narrator" (TTS covers when it fails);
//                     HUB_NARRATOR_KEY or HUB_NARRATOR_KEY_FILE
//
// Each key is sent only to its own service's URL, and never logged. The old LOCAL_AI_KEY_FILE (one key
// for every local service on the box) still works: it is used for the LLM, TTS and narrator when they
// have no key of their own.
//
// Voice needs STT, LLM and TTS.

export type ServiceId = "llm" | "stt" | "tts" | "narrator";
/** Where a service's key comes from: the token itself, or a file holding it. */
export type KeySource = { value: string } | { file: string };

export type LocalAi = {
  /** Each server's root URL (no /v1), or null when it is off. */
  llmUrl: string | null;
  sttUrl: string | null;
  ttsUrl: string | null;
  narratorUrl: string | null;
  llmModel: string;
  sttModel: string | null;
  ttsModel: string | null;
  /** The default voice; null: the server's own default for Kokoro (bm_george). */
  ttsVoice: string | null;
  keys: Record<ServiceId, KeySource | null>;
  /** The LLM key file (HUB_LLM_KEY_FILE or LOCAL_AI_KEY_FILE), for callers that only read files. */
  keyFile: string | null;
  /** STT, LLM and TTS are all set. */
  voice: boolean;
};

/** A server's root URL: trailing slashes, /v1 and an endpoint path removed. Blank or not an http(s)
    URL: null (that service is off; `bun run doctor` says why). */
export function serviceRoot(raw: string | undefined): string | null {
  const v = (raw ?? "").trim();
  if (!v) return null;
  if (!/^https?:\/\/[^\s/]+(\/\S*)?$/i.test(v)) return null;
  return v.replace(/\/+$/, "")
    .replace(/\/v1\/(chat\/completions|completions|audio\/transcriptions|audio\/speech)$/, "")
    .replace(/\/v1$/, "");
}

/** Local servers (loopback, private addresses, LAN and tailnet names) get llama.cpp's extras (no
    thinking, prompt cache); hosted APIs would refuse those fields. */
export function isLocalUrl(url: string): boolean {
  let host: string;
  try { host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, ""); } catch { return false; }
  return host === "localhost" || host === "::1" || /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(host) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)
    || !host.includes(".") || /\.(local|lan|internal|home\.arpa|ts\.net)$/.test(host);
}

const val = (v: string | undefined) => v?.trim() || null;

function key(env: Record<string, string | undefined>, prefix: string, legacy: boolean): KeySource | null {
  const v = val(env[`${prefix}_KEY`]);
  if (v) return { value: v };
  const f = val(env[`${prefix}_KEY_FILE`]) ?? (legacy ? val(env.LOCAL_AI_KEY_FILE) : null);
  return f ? { file: f } : null;
}

export function localAi(env: Record<string, string | undefined> = process.env): LocalAi {
  const llmUrl = serviceRoot(env.HUB_LLM_URL);
  const sttUrl = serviceRoot(env.HUB_STT_URL);
  const ttsUrl = serviceRoot(env.HUB_TTS_URL);
  const keys = {
    llm: key(env, "HUB_LLM", true),
    stt: key(env, "HUB_STT", false),
    tts: key(env, "HUB_TTS", true),
    narrator: key(env, "HUB_NARRATOR", true),
  };
  return {
    llmUrl, sttUrl, ttsUrl,
    narratorUrl: serviceRoot(env.HUB_NARRATOR_URL),
    llmModel: val(env.HUB_LLM_MODEL) ?? "local",
    sttModel: val(env.HUB_STT_MODEL),
    ttsModel: val(env.HUB_TTS_MODEL),
    ttsVoice: val(env.HUB_TTS_VOICE) ?? val(env.HUB_VOICE),
    keys,
    keyFile: keys.llm && "file" in keys.llm ? keys.llm.file : null,
    voice: !!(sttUrl && llmUrl && ttsUrl),
  };
}
