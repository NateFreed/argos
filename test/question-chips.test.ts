// Option buttons under a Secretary/Study question: answering marks it answered and sends the choice as the owner's reply.
import { afterEach, expect, test } from "bun:test";
import { setWakeHook } from "../src/threads";
import { cleanup, harness } from "./core/helpers";

afterEach(cleanup);

test("answering a thread question sends the reply, wakes, and refuses a second answer", async () => {
  const h = harness();
  const woke: string[] = [];
  setWakeHook(t => { woke.push(t); });
  const q = await h.call("POST", "/api/threads/secretary/messages", { role: "agent", kind: "question", text: "Which?", meta: { options: ["A", "B"] } });
  const id = q.body.id;
  const r = await h.call("POST", `/api/threads/secretary/messages/${id}/answer`, { text: "A" });
  expect(r.status).toBe(201);
  expect(woke).toEqual(["secretary"]);
  const msgs = (await h.call("GET", "/api/threads/secretary/messages")).body.messages;
  expect(msgs[0].meta).toMatchObject({ answered: 1, answer: "A" });
  expect(msgs[1]).toMatchObject({ role: "owner", text: "A" });
  expect((await h.call("POST", `/api/threads/secretary/messages/${id}/answer`, { text: "B" })).status).toBe(409);
  expect((await h.call("POST", `/api/threads/study/messages/${id}/answer`, { text: "B" })).status).toBe(404);
});

test("wake:false doesn't wake the agent", async () => {
  const h = harness();
  const woke: string[] = [];
  setWakeHook(t => { woke.push(t); });
  const q = await h.call("POST", "/api/threads/study/messages", { role: "agent", kind: "question", text: "Save?", meta: { options: ["Save"] } });
  expect((await h.call("POST", `/api/threads/study/messages/${q.body.id}/answer`, { text: "Save", wake: false })).status).toBe(201);
  expect(woke).toEqual([]);
});

test("marking a thread read twice publishes only once (an open chat reloads on each event)", async () => {
  const h = harness();
  await h.call("POST", "/api/threads/secretary/messages", { role: "agent", text: "hi", wake: false });
  const ev = await h.app.handle(new Request("http://127.0.0.1/api/events"));
  const reader = ev.body!.getReader();
  const dec = new TextDecoder();
  await reader.read(); // the connection preamble
  const read = async () => { await h.call("POST", "/api/threads/secretary/read", {}); };
  await read();
  const first = dec.decode((await reader.read()).value);
  expect(first).toContain("threads");
  await read();
  const next = await Promise.race([reader.read(), new Promise(r => setTimeout(() => r("none"), 300))]);
  expect(next).toBe("none");
});
