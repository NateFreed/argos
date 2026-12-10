// Optional parts: the AI service settings, GET /api/features, voice when it isn't set up, each key
// going only to its own service, Claude Code lookup, and the Builder's self-update settings.

import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { childPath, findClaude, runClaude, CLAUDE_MISSING } from "../src/claude/run";
import { features, registerFeatures } from "../src/features";
import { isLocalUrl, localAi, serviceRoot } from "../src/localai";
import { hubRepo, restartCommand, restartHubSoon } from "../src/builder/merge";
import { appRules, APP_RULES_MARK } from "../src/builder/prompts";
import { createVoice } from "../src/voice/index";
import { userFolders } from "../src/config";
import { makeBuilder } from "./builder-helpers";

const tmp = () => mkdtempSync(join(tmpdir(), "features-"));

describe("AI service settings", () => {
  test("blank is off; any spelling of the base URL works", () => {
    expect(localAi({}).voice).toBe(false);
    expect(localAi({}).llmUrl).toBeNull();
    expect(serviceRoot("http://127.0.0.1:11501/v1/chat/completions")).toBe("http://127.0.0.1:11501");
    expect(serviceRoot("https://api.openai.com/v1/")).toBe("https://api.openai.com");
    expect(serviceRoot("https://api.groq.com/openai/v1")).toBe("https://api.groq.com/openai");
    expect(serviceRoot("not a url")).toBeNull();
    const a = localAi({ HUB_STT_URL: "http://127.0.0.1:11503", HUB_LLM_URL: "http://127.0.0.1:11501/v1", HUB_TTS_URL: "http://127.0.0.1:11505" });
    expect(a.voice).toBe(true);
    expect(a.llmUrl).toBe("http://127.0.0.1:11501");
  });

  test("each service has its own key; the old shared key file covers LLM, TTS and narrator only", () => {
    const a = localAi({ HUB_LLM_KEY: "l", HUB_STT_KEY_FILE: "/k/stt", HUB_TTS_KEY: "t" });
    expect(a.keys).toEqual({ llm: { value: "l" }, stt: { file: "/k/stt" }, tts: { value: "t" }, narrator: null });
    const b = localAi({ LOCAL_AI_KEY_FILE: "/k/shared" });
    expect(b.keys).toEqual({ llm: { file: "/k/shared" }, stt: null, tts: { file: "/k/shared" }, narrator: { file: "/k/shared" } });
    expect(localAi({ HUB_VOICE: "bm_lewis" }).ttsVoice).toBe("bm_lewis");
    expect(localAi({ HUB_TTS_VOICE: "alloy", HUB_VOICE: "x" }).ttsVoice).toBe("alloy");
  });

  test("local means the box, the LAN or the tailnet", () => {
    for (const u of ["http://127.0.0.1:1", "http://localhost:1", "http://192.168.1.5:8080", "http://box.tail1234.ts.net", "http://gpu:8080", "http://[::1]:1"]) expect(isLocalUrl(u)).toBe(true);
    for (const u of ["https://api.openai.com", "https://openrouter.ai/api", "https://api.groq.com/openai"]) expect(isLocalUrl(u)).toBe(false);
  });
});

describe("GET /api/features", () => {
  test("booleans only, from the environment", async () => {
    const f = features({ HOME: tmp(), PATH: "", HUB_CLAUDE_BIN: "/nonexistent/claude", HUB_LLM_URL: "http://127.0.0.1:1", HUB_MAIL: "on" });
    expect(f).toEqual({ voice: false, llm: true, mail: true, claude: false, builder: false });
    const app = { handle: async (_: Request) => new Response("inner") };
    registerFeatures(app, () => f);
    const r = await app.handle(new Request("http://127.0.0.1/api/features", { headers: { "Sec-Fetch-Site": "same-origin" } }));
    expect(await r.json()).toEqual(f);
    expect((await app.handle(new Request("http://127.0.0.1/api/features", { headers: { "Sec-Fetch-Site": "cross-site" } }))).status).toBe(403);
    expect(await (await app.handle(new Request("http://127.0.0.1/other"))).text()).toBe("inner");
  });
});

describe("voice when it isn't set up", () => {
  test("health says configured:false and the routes answer 503 voice_off without calling anything", async () => {
    const calls: string[] = [];
    const v = createVoice({ whisperUrl: null, llmUrl: null, ttsUrl: null, narratorUrl: null, keyFile: null, log: () => {}, fetch: async u => { calls.push(u); return new Response(""); } });
    const h = await (await v.route(new Request("http://127.0.0.1/api/voice/health")))!.json();
    expect(h).toEqual({ ok: false, configured: false, stt: false, llm: false, tts: false });
    for (const p of ["/api/voice/reply", "/api/voice/speak", "/api/voice/warm"]) {
      const r = (await v.route(new Request(`http://127.0.0.1${p}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: "Hi." }) })))!;
      expect(r.status).toBe(503);
      expect(await r.json()).toEqual({ error: "voice_off" });
    }
    expect(calls).toEqual([]);
  });

  test("speak works with only text to speech, with no key", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const v = createVoice({ whisperUrl: null, llmUrl: null, ttsUrl: "http://127.0.0.1:9", narratorUrl: null, keyFile: null, log: () => {},
      fetch: async (url, init) => { calls.push({ url, init }); return new Response(new Uint8Array(44)); } });
    await v.route(new Request("http://127.0.0.1/api/voice/speak", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: "Hi there." }) }));
    expect(calls[0]!.url).toBe("http://127.0.0.1:9/v1/audio/speech");
    expect((calls[0]!.init!.headers as Record<string, string>).Authorization).toBeUndefined();
  });
});

describe("hosted services", () => {
  test("each key goes only to its own URL; a hosted LLM gets no llama.cpp extras and no warm-up", async () => {
    const env = { ...process.env };
    Object.assign(process.env, {
      HUB_LLM_URL: "https://llm.example.com/v1", HUB_LLM_KEY: "llm-key", HUB_LLM_MODEL: "gpt-x",
      HUB_STT_URL: "https://stt.example.com/v1", HUB_STT_KEY: "stt-key", HUB_STT_MODEL: "whisper-1",
      HUB_TTS_URL: "https://tts.example.com/v1", HUB_TTS_KEY: "tts-key", HUB_TTS_MODEL: "tts-1", HUB_TTS_VOICE: "alloy",
    });
    delete process.env.HUB_NARRATOR_URL;
    delete process.env.LOCAL_AI_KEY_FILE;
    try {
      const calls: { url: string; auth?: string; body?: any; form?: FormData }[] = [];
      const v = createVoice({ log: () => {}, claude: async function* () { yield "x"; }, fetch: async (url, init) => {
        const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
        calls.push({ url, auth, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined, form: init?.body instanceof FormData ? init.body : undefined });
        if (url.includes("/chat/")) return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "Hello." } }] })}\n\ndata: [DONE]\n\n`);
        if (url.includes("/transcriptions")) return Response.json({ text: "hello" });
        return new Response(new Uint8Array(44));
      } });
      const post = (p: string, body: unknown) => v.route(new Request(`http://127.0.0.1${p}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
      await (await post("/api/voice/reply", { text: "hi" }))!.text();
      await post("/api/voice/warm", { agent: { id: "a" } });
      await post("/api/voice/speak", { text: "Hi there." });
      const chat = calls.find(c => c.url === "https://llm.example.com/v1/chat/completions")!;
      expect(chat.auth).toBe("Bearer llm-key");
      expect(chat.body.model).toBe("gpt-x");
      expect(chat.body.chat_template_kwargs).toBeUndefined();
      expect(calls.filter(c => c.url.includes("/chat/")).length).toBe(1);   // no warm-up call
      const speech = calls.find(c => c.url === "https://tts.example.com/v1/audio/speech")!;
      expect(speech.auth).toBe("Bearer tts-key");
      expect(speech.body).toMatchObject({ model: "tts-1", voice: "alloy" });
      // STT, straight through the client
      const { transcribe } = await import("../src/voice/services");
      await transcribe(v.services, new Uint8Array(44));
      const stt = calls.find(c => c.url === "https://stt.example.com/v1/audio/transcriptions")!;
      expect(stt.auth).toBe("Bearer stt-key");
      expect(stt.form!.get("model")).toBe("whisper-1");
      for (const c of calls) {
        const host = new URL(c.url).host.split(".")[0]!;
        if (c.auth) expect(c.auth).toBe(`Bearer ${host}-key`);
      }
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k];
      Object.assign(process.env, env);
    }
  });
});

describe("Claude Code", () => {
  test("found by name on PATH, in ~/.local/bin, or by path; missing is null and runs say so", async () => {
    const home = tmp();
    const bin = join(home, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "claude"), "#!/bin/sh\n");
    chmodSync(join(bin, "claude"), 0o755);
    expect(findClaude({ HOME: home, PATH: bin })).toBe(join(bin, "claude"));
    expect(findClaude({ HOME: home, PATH: "", HUB_CLAUDE_BIN: join(bin, "claude") })).toBe(join(bin, "claude"));
    expect(findClaude({ HOME: home, PATH: "", HUB_CLAUDE_BIN: "/nonexistent/claude" })).toBeNull();
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    writeFileSync(join(home, ".local", "bin", "claude-x"), "#!/bin/sh\n");
    chmodSync(join(home, ".local", "bin", "claude-x"), 0o755);
    expect(findClaude({ HOME: home, PATH: "", HUB_CLAUDE_BIN: "claude-x" })).toBe(join(home, ".local", "bin", "claude-x"));
    expect(childPath(join(home, ".local", "bin", "claude"))).toBe(`${join(home, ".local", "bin")}:/usr/local/bin:/usr/bin:/bin`);
    const prev = process.env.HUB_CLAUDE_BIN;
    process.env.HUB_CLAUDE_BIN = "/nonexistent/claude";
    try {
      const r = await runClaude({ cwd: home, prompt: "hi", model: "haiku", permissionMode: "default" });
      expect(r).toMatchObject({ ok: false, error: CLAUDE_MISSING });
    } finally { if (prev === undefined) delete process.env.HUB_CLAUDE_BIN; else process.env.HUB_CLAUDE_BIN = prev; }
  });
});

describe("Builder self-update settings", () => {
  test("the repo defaults to the one the server runs from; worktrees beside it", () => {
    const repo = resolve(import.meta.dir, "..");
    expect(hubRepo({})).toEqual({ dir: repo, worktrees: `${repo}-wt` });
    expect(hubRepo({ HUB_REPO_DIR: "/srv/argos", HUB_WORKTREE_DIR: "/srv/wt" })).toEqual({ dir: "/srv/argos", worktrees: "/srv/wt" });
  });

  test("restart: HUB_RESTART_CMD, else systemctl under systemd, else exit for the supervisor", () => {
    expect(restartCommand({ HUB_RESTART_CMD: "docker restart argos" })).toBe("docker restart argos");
    expect(restartCommand({ INVOCATION_ID: "abc" })).toBe("systemctl --user restart argos");
    expect(restartCommand({})).toBeNull();
    const spawned: string[][] = [];
    restartHubSoon(c => spawned.push(c), { INVOCATION_ID: "x" }, () => { throw new Error("must not exit"); });
    expect(spawned).toEqual([["sh", "-c", "sleep 2; systemctl --user restart argos"]]);
  });

  test("the rules name the configured folders and nothing machine-specific", () => {
    const r = appRules("/srv/argos", "/srv/argos-wt");
    expect(r).toContain("git -C /srv/argos worktree add /srv/argos-wt/<branch>");
    expect(r).toContain(APP_RULES_MARK);
    for (const bad of ["mise", "/home/", "Tailscale"]) expect(r).not.toContain(bad);
  });
});

describe("folders", () => {
  test("default under $XDG_DATA_HOME/argos; each can be moved", () => {
    const f = userFolders({ HOME: "/h", XDG_DATA_HOME: "/d" });
    expect(f).toEqual({ sectors: "/d/argos/sectors", notebook: "/d/argos/notebook", studyOut: "/d/argos/study-out", drop: "/d/argos/Drop", projects: "/h/Projects" });
    expect(userFolders({ HOME: "/h", HUB_DROP_DIR: "/x" }).drop).toBe("/x");
  });
});

describe("without Claude Code", () => {
  test("a Builder agent doesn't run; its thread says Claude Code isn't set up", async () => {
    const t = await makeBuilder({ claudeReady: () => false });
    const p = await t.newProject();
    await t.say(p.id, "Hello?");
    await t.b.runtime.idle();
    expect(t.calls.length).toBe(0);
    const thread = await t.get(`/api/builder/projects/${p.id}/thread`);
    expect(JSON.stringify(thread)).toContain("Claude Code isn't set up on this box");
  });
});
