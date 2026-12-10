// The bridge's page side without a browser: voice-bridge.js run against a fake window, document,
// localStorage and fetch. Covers the startup (NucVoice usable at once, health checked behind it),
// NucVoice.ask with the agent's tools, Claude's answers, and the speaking speed.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = readFileSync(join(import.meta.dir, "..", "src", "voice", "web", "voice-bridge.js"), "utf8");
const DOWN = "The box's model isn't answering right now";

type Route = (body: any) => Response | Promise<Response>;
const sse = (...events: [string, object][]) =>
  new Response(events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } });
const healthy: Route = () => Response.json({ ok: true, stt: true, llm: true, tts: true });

/** Runs the bridge in a fake page. `routes` answer /api/voice/<name>; replies are taken in order. */
function page(routes: { health?: Route; reply?: Route[] } = {}) {
  const fired: string[] = [];
  const posts: any[] = [];
  const store = new Map<string, string>();
  const replies = [...(routes.reply ?? [])];
  const fetch = async (url: string, init?: RequestInit) => {
    const name = String(url).replace("/api/voice/", "");
    if (name === "health") return (routes.health ?? healthy)(null);
    const body = JSON.parse(String(init?.body));
    posts.push({ name, body });
    if (name === "reply") return replies.shift()!(body);
    return new Response("no", { status: 404 });
  };
  const window: any = {
    location: { origin: "https://argos.example" },
    addEventListener() {},
    dispatchEvent(e: { type: string }) { fired.push(e.type); return true; },
  };
  const document = { currentScript: { src: "https://argos.example/review/voice-bridge.js" }, visibilityState: "visible", addEventListener() {}, createElement: () => ({}), head: { appendChild() {} } };
  const localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
  class CustomEvent { constructor(public type: string, public init?: object) {} }
  new Function("window", "document", "localStorage", "fetch", "CustomEvent", "location", "module", SRC)(
    window, document, localStorage, fetch, CustomEvent, window.location, undefined);
  return { NucVoice: window.NucVoice, fired, posts, store };
}
const tick = () => new Promise(r => setTimeout(r, 0));

describe("startup: NucVoice is usable as soon as the script runs", () => {
  test("defined synchronously with available = true; nucvoice:ready fires on the next tick; ready resolves after the health check", async () => {
    const p = page();
    expect(p.NucVoice).toBeDefined();
    expect(p.NucVoice.available).toBe(true);
    expect(p.fired).toEqual([]);                    // not during the script itself
    await tick();
    expect(p.fired).toEqual(["nucvoice:ready"]);
    expect(await p.NucVoice.ready).toBe(true);
    expect(p.NucVoice.available).toBe(true);
    expect(p.fired).toEqual(["nucvoice:ready"]);    // no second event when the check agrees
  });

  test("services down: available turns false with nucvoice:unavailable, and ask() says so through onError", async () => {
    const p = page({ health: () => Response.json({ ok: false, stt: true, llm: false, tts: true }) });
    expect(p.NucVoice.available).toBe(true);
    expect(await p.NucVoice.ready).toBe(false);
    expect(p.NucVoice.available).toBe(false);
    expect(p.fired).toEqual(["nucvoice:ready", "nucvoice:unavailable"]);
    const errors: string[] = [];
    await expect(p.NucVoice.ask({ text: "Hi", onError: (m: string) => errors.push(m) })).rejects.toThrow(DOWN);
    expect(errors).toEqual([DOWN]);
    expect(p.posts).toEqual([]);
  });

  test("ask() sent during the health check waits for it, then goes ahead", async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const p = page({ health: async () => { await gate; return healthy(null); }, reply: [() => sse(["delta", { text: "Hello." }], ["done", {}])] });
    const answer = p.NucVoice.ask({ text: "Hi" });
    await new Promise(r => setTimeout(r, 50));
    expect(p.posts).toEqual([]);                    // still waiting on the check
    release();
    expect(await answer).toBe("Hello.");
  });
});

describe("NucVoice.ask with tools", () => {
  test("add_task runs through onAction; its result goes back to the hub; the agent's words follow", async () => {
    const actions: any[] = [];
    const p = page({ reply: [
      () => sse(["tool", { call: { id: "c1", name: "add_task", args: { title: "Email Hale", when: "2026-12-09", urgent: false } } }], ["done", { pending: true }]),
      () => sse(["delta", { text: "Added it for tomorrow." }], ["done", {}]),
    ] });
    const text = await p.NucVoice.ask({ text: "Add a to-do to email Hale tomorrow.", onAction: (a: any) => { actions.push(a); return { ok: true }; } });
    expect(text).toBe("Added it for tomorrow.");
    expect(actions).toEqual([{ type: "add_task", title: "Email Hale", when: "2026-12-09", urgent: false, note: "", id: "c1" }]);
    expect(p.posts[0].body.tools).toEqual(["add_task", "set_speech_rate", "note_request", "ask_claude"]);
    expect(p.posts[0].body.rate).toBe(1.1);
    expect(p.posts[1].body.steps).toEqual([{ call: { id: "c1", name: "add_task", args: { title: "Email Hale", when: "2026-12-09", urgent: false } }, result: { ok: true } }]);
  });

  test("a page without onAction can't add to-dos, and a page that doesn't confirm hasn't added one", async () => {
    const p = page({ reply: [
      () => sse(["tool", { call: { id: "c1", name: "add_task", args: { title: "x", when: "today" } } }], ["done", { pending: true }]),
      () => sse(["done", {}]),
    ] });
    expect(await p.NucVoice.ask({ text: "Add x." })).toBe("That didn't work: this screen can't add to-dos.");
    expect(p.posts[0].body.tools).toEqual(["set_speech_rate", "note_request", "ask_claude"]);
    const q = page({ reply: [
      () => sse(["tool", { call: { id: "c1", name: "add_task", args: { title: "x", when: "today" } } }], ["done", { pending: true }]),
      () => sse(["delta", { text: "I couldn't add it." }], ["done", {}]),
    ] });
    await q.NucVoice.ask({ text: "Add x.", onAction: () => undefined });
    expect(q.posts[1].body.steps[0].result).toEqual({ ok: false, reason: "the page didn't confirm it" });
  });

  test("set_speech_rate changes the speed for real (kept on the device) and tells the page", async () => {
    const actions: any[] = [];
    const p = page({ reply: [
      () => sse(["tool", { call: { id: "r1", name: "set_speech_rate", args: { value: 1.3 } } }], ["done", { pending: true }]),
      () => sse(["delta", { text: "Is this better?" }], ["done", {}]),
    ] });
    expect(p.NucVoice.rate).toBe(1.1);
    await p.NucVoice.ask({ text: "Talk faster.", onAction: (a: any) => { actions.push(a); return { ok: true }; } });
    expect(p.NucVoice.rate).toBe(1.3);
    expect(p.store.get("nucvoice.rate")).toBe("1.3");
    expect(actions).toEqual([{ type: "rate", value: 1.3 }]);
    expect(p.posts[1].body.rate).toBe(1.3);
    expect(p.NucVoice.setRate(9)).toBe(1.4);
    expect(p.NucVoice.setRate("slow")).toBe(1.4);   // not a number: unchanged
  });

  test("a request saved on the hub is shown to the page as {type:'request'}", async () => {
    const actions: any[] = [];
    const p = page({ reply: [() => sse(
      ["tool", { call: { id: "n1", name: "note_request", args: { text: "Read my email.", id: 7 } }, result: { ok: true } }],
      ["delta", { text: "Saved for the builders." }], ["done", {}],
    )] });
    await p.NucVoice.ask({ text: "I wish you could read my email.", onAction: (a: any) => { actions.push(a); return { ok: true }; } });
    expect(actions).toEqual([{ type: "request", text: "Read my email.", id: 7 }]);
    expect(p.posts).toHaveLength(1);
  });

  test("Claude's answer: onEscalate asking then answered, the reply marked by: 'claude'", async () => {
    const states: string[] = [], replies: any[] = [];
    const p = page({ reply: [() => sse(
      ["claude", { state: "asking", depth: "quick" }],
      ["delta", { text: "Four.", by: "claude" }],
      ["claude", { state: "answered", model: "sonnet" }], ["done", {}],
    )] });
    const text = await p.NucVoice.ask({ text: "Ask Claude what 2+2 is.", onEscalate: (s: string) => states.push(s), onReply: (t: string, d: boolean, info: any) => replies.push([t, d, info]) });
    expect(text).toBe("Four.");
    expect(states).toEqual(["asking", "answered"]);
    expect(replies).toEqual([["Four.", false, { by: "claude" }]]);
  });

  test("a model error mid-reply is an error, not silence", async () => {
    const p = page({ reply: [() => sse(["error", { error: "llm_unavailable" }])] });
    await expect(p.NucVoice.ask({ text: "Hi" })).rejects.toThrow("The model isn't answering on the box");
  });
});
