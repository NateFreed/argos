// The model (HUB_LLM_URL, any OpenAI-compatible server, local by default; see src/localai.ts). Not
// set: localModel() throws and callers go without. The optional key (HUB_LLM_KEY or HUB_LLM_KEY_FILE)
// is sent only to that URL, read at each call and never logged. Calls are queued one at a time so a burst of email doesn't pile onto the GPU.

import { readFileSync } from "node:fs";
import { localAi } from "../localai";

export type ChatJson = (req: {
  system: string; user: string; schema: Record<string, unknown>; signal?: AbortSignal;
  /** Default 900. */
  maxTokens?: number;
  /** Default the client's (90 s). */
  timeoutMs?: number;
}) => Promise<string>;

export type LlmOptions = {
  url?: string;
  model?: string;
  keyFile?: string;
  timeoutMs?: number;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
};

let queue: Promise<unknown> = Promise.resolve();

function serial<T>(fn: () => Promise<T>): Promise<T> {
  const p = queue.then(fn, fn);
  queue = p.catch(() => {});
  return p;
}

export function localModel(o: LlmOptions = {}): ChatJson {
  const ai = localAi();
  const url = o.url ?? (ai.llmUrl ? `${ai.llmUrl}/v1/chat/completions` : null);
  if (!url) throw new Error("no local model is set up (HUB_LLM_URL)");
  const model = o.model ?? ai.llmModel;
  const keyFile = o.keyFile ?? ai.keyFile;
  const keyValue = o.keyFile === undefined && ai.keys.llm && "value" in ai.keys.llm ? ai.keys.llm.value : null;
  const doFetch = o.fetch ?? fetch;
  if (!/^https?:\/\/[^\s/]+\//.test(url)) throw new Error("HUB_LLM_URL must be an http(s) URL");
  return req => serial(async () => {
    let key: string | null = keyValue;
    if (!key && keyFile) try { key = readFileSync(keyFile, "utf8").split("\n").map(l => l.trim()).find(l => l && !l.startsWith("#")) ?? null; } catch { throw new Error("local model key file is missing"); }
    const signal = AbortSignal.any([AbortSignal.timeout(req.timeoutMs ?? o.timeoutMs ?? 90_000), ...(req.signal ? [req.signal] : [])]);
    const res = await doFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: Math.min(Math.max(req.maxTokens ?? 900, 100), 4000),
        messages: [{ role: "system", content: req.system }, { role: "user", content: req.user }],
        response_format: { type: "json_schema", json_schema: { name: "events", strict: true, schema: req.schema } },
      }),
      signal,
    });
    if (!res.ok) throw new Error(`local model answered HTTP ${res.status}`);
    const body = await res.json() as { choices?: { message?: { content?: string } }[] };
    const content = body.choices?.[0]?.message?.content;
    if (typeof content !== "string") throw new Error("local model returned no content");
    return content;
  });
}
