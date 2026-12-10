// Drop against the real core: file messages land in the right threads, and "drop" events go out.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerDrop } from "../src/drop/index";
import { setWakeHook } from "../src/threads";
import { cleanup, harness } from "./core/helpers";

const dirs: string[] = [];
afterEach(() => { cleanup(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

test("uploads post file messages to secretary and builder:<id>, wake only when asked, and publish drop", async () => {
  const h = harness();
  const root = mkdtempSync(join(tmpdir(), "drop-core-")); dirs.push(root);
  registerDrop(h.app, h.db, { root, log: () => {}, freeBytes: () => 1e12 });
  const woke: string[] = [];
  setWakeHook(t => { woke.push(t); });

  // listen to events
  const ev = await h.app.handle(new Request("http://127.0.0.1/api/events"));
  const reader = ev.body!.getReader();
  const up = (dest: string, name: string, extra = "") => h.app.handle(new Request(`http://127.0.0.1/api/drop/upload?dest=${encodeURIComponent(dest)}${extra}`, {
    method: "POST", headers: { "X-Drop": "1", "X-Drop-Name": name, "Sec-Fetch-Site": "same-origin" }, body: "data",
  }));
  expect((await up("secretary", "syllabus.pdf")).status).toBe(201);
  expect((await up("project:recipes", "sketch.jpg")).status).toBe(201);
  expect((await up("secretary", "b.pdf", "&wake=1")).status).toBe(201);
  expect((await up("inbox", "loose.txt")).status).toBe(201);

  const sec = await h.call("GET", "/api/threads/secretary/messages");
  expect(sec.body.messages?.map((m: any) => m.kind) ?? sec.body.map((m: any) => m.kind)).toEqual(["file", "file"]);
  const msgs = sec.body.messages ?? sec.body;
  expect(msgs[0].meta).toMatchObject({ name: "syllabus.pdf", dest: "secretary" });
  expect(msgs[0].role).toBe("owner");
  const pj = await h.call("GET", "/api/threads/" + encodeURIComponent("builder:recipes") + "/messages");
  expect((pj.body.messages ?? pj.body)[0].meta.name).toBe("sketch.jpg");
  expect(woke).toEqual(["secretary"]); // only the upload that asked for it

  let text = "";
  const dec = new TextDecoder();
  for (let i = 0; i < 12 && (text.match(/"type":"drop"/g) || []).length < 4; i++) text += dec.decode((await reader.read()).value);
  expect((text.match(/"type":"drop"/g) || []).length).toBe(4);
  await reader.cancel();
});
