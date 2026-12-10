import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { addTask, DAY, localMs, makeStudy, NOW } from "./study-helpers";
import { coursePath } from "../src/study/notebook";
import mcp, { tools } from "../src/study/mcp-tools";

const PAGE = [
  "# HIST 115 · Ancient Rome", "",
  "## Syllabus summary", "A survey of Rome from the Republic to the Principate.", "",
  "## Grading", "Midterm 30%, final 40%, papers 30%.", "",
  "## Professor", "Livia Drusus", "",
  "## What's been covered", "- The Republic", "- The Civil Wars", "- The Principate", "",
  "## Weak spots", "", "## Materials", "Ancient Rome reader.", "",
].join("\n");
const writePage = (code: string, md = PAGE) => { mkdirSync(join(process.env.HUB_NOTEBOOK!, "courses"), { recursive: true }); writeFileSync(coursePath(code), md); };

describe("courses", () => {
  test("lists courses from the calendar, marks closed ones", async () => {
    const h = await makeStudy();
    h.course("HIST 115", "Ancient Rome");
    h.course("LEAD 385A", "Practicum", "This course closed on Dec 4, 2026");
    h.study.cal.noteCourse("ECON 101"); // named only by a class feed
    const r = await h.call("GET", "/api/study/courses");
    expect(r.status).toBe(200);
    const by = Object.fromEntries(r.body.courses.map((c: any) => [c.code, c]));
    expect(by["HIST 115"].active).toBe(true);
    expect(by["LEAD 385A"].active).toBe(false);
    expect(by["ECON 101"].active).toBe(true);
    expect(by["HIST 115"].has_notes).toBe(false);
    expect(by["HIST 115"].readiness).toBeNull();
  });

  test("a course page starts empty; asked to, the box drafts one from the calendar and marks it a draft", async () => {
    const h = await makeStudy();
    h.course("HIST 115", "Ancient Rome");
    h.study.cal.upsert("feed:Classes", { source: "feed-classes", sourceUid: "c1", title: "HIST 115 Lecture", course: "HIST 115", kind: "class", start: localMs("2026-12-14", 10), end: localMs("2026-12-14", 11, 15), location: "Room 204", provenance: "Class schedule" });
    h.study.cal.upsert("feed:Classes", { source: "feed-classes", sourceUid: "c2", title: "HIST 115 Lecture", course: "HIST 115", kind: "class", start: localMs("2026-12-21", 10), end: localMs("2026-12-21", 11, 15), location: "Room 204", provenance: "Class schedule" });
    h.study.cal.upsert("imported-deadlines:1", { source: "imported-deadlines", sourceUid: "1/1", title: "Paper 1", start: NOW + 3 * DAY, end: NOW + 3 * DAY, kind: "deadline", course: "HIST 115", provenance: "Imported deadlines, HIST 115" });
    const before = await h.call("GET", "/api/study/courses/HIST%20115");
    expect(before.body.note.exists).toBe(false);
    expect(existsSync(coursePath("HIST 115"))).toBe(false); // opening a course writes nothing
    const r = await h.call("POST", "/api/study/courses/HIST%20115/draft", {});
    expect(r.status).toBe(201);
    expect(r.body.result).toBe("written");
    expect(coursePath("HIST 115")).toEndWith("courses/HIST-115.md");
    const md = readFileSync(coursePath("HIST 115"), "utf8");
    expect(md).toContain("<!-- draft:");
    expect(md).toContain("## Weak spots");
    expect(md.match(/Mondays, 10/g)).toHaveLength(1); // one line per weekly slot
    expect(md).toContain("Room 204");
    expect(md).toContain("Paper 1");
    expect(h.chatLog.length).toBe(0); // no model involved
    const c = await h.call("GET", "/api/study/courses/HIST%20115");
    expect(c.body.note.exists).toBe(true);
    expect(c.body.note.draft).toBe(true);
    expect(c.body.note.covered).toEqual([]);
  });

  test("never overwrites a page that exists", async () => {
    const h = await makeStudy();
    h.course("HIST 115", "Ancient Rome");
    writePage("HIST 115", "# HIST 115\n\n## Professor\nMine.\n");
    expect(h.study.startDraft("HIST 115", null)).toBe("exists");
    expect((await h.call("POST", "/api/study/courses/HIST%20115/draft", {})).body.result).toBe("exists");
    expect(readFileSync(coursePath("HIST 115"), "utf8")).toContain("Mine.");
    const c = await h.call("GET", "/api/study/courses/HIST%20115");
    expect(c.body.note.draft).toBe(false);
    expect(c.body.note.professor).toBe("Mine.");
  });

  test("adds a covered or weak-spot line, only to an existing page", async () => {
    const h = await makeStudy();
    h.course("HIST 115", "Ancient Rome");
    expect((await h.call("POST", "/api/study/courses/HIST%20115/notes", { section: "weak", text: "Gracchi reforms" })).status).toBe(409);
    h.study.startDraft("HIST 115", null);
    const r = await h.call("POST", "/api/study/courses/HIST%20115/notes", { section: "weak", text: "Gracchi reforms" });
    expect(r.status).toBe(200);
    expect(r.body.note.weak).toContain("Gracchi reforms");
    await h.call("POST", "/api/study/courses/HIST%20115/notes", { section: "covered", text: "The Gracchi" });
    expect((await h.call("GET", "/api/study/courses/HIST%20115")).body.note.covered).toEqual(["The Gracchi"]);
  });

  test("a course says where each deadline came from", async () => {
    const h = await makeStudy();
    h.course("HIST 115", "Ancient Rome");
    h.study.cal.upsert("imported-deadlines:1", { source: "imported-deadlines", sourceUid: "a1", title: "Paper 1", start: NOW + 3 * DAY, end: NOW + 3 * DAY, kind: "deadline", course: "HIST 115", provenance: "Imported deadlines, HIST 115" });
    h.study.cal.upsert("email:m1", { source: "found-in-email", sourceUid: "s1", title: "Midterm exam", start: NOW + 9 * DAY, end: NOW + 9 * DAY, kind: "deadline", course: "HIST 115", provenance: "Found in an email from Prof. Drusus" });
    const c = await h.call("GET", "/api/study/courses/HIST%20115");
    expect(c.body.deadline_list.map((d: any) => d.title)).toEqual(["Paper 1", "Midterm exam"]);
    expect(c.body.deadline_list[1].provenance).toBe("Found in an email from Prof. Drusus");
    expect(c.body.tests.map((t: any) => t.title)).toEqual(["Midterm exam"]);
    expect(c.body.deadline_footer).toBe("From the deadline list: 1 of 2 imported.");
  });
});

describe("Quiz me and readiness", () => {
  const setup = async () => {
    const h = await makeStudy({
      reply: ((r: { system: string }) => r.system.includes("grade") ? JSON.stringify({ grade: "got", feedback: "Yes, that's it." })
        : JSON.stringify({ question: "What ended the Republic's collapse in 27 BC?", reference: "Octavian became Augustus.", topic: "The Principate" })) as never,
    } as never);
    h.course("HIST 115", "Ancient Rome");
    writePage("HIST 115");
    return h;
  };

  test("asks from the notes, grades the answer, records it, and readiness is built from results", async () => {
    const h = await setup();
    expect((await h.call("GET", "/api/study/readiness?course=HIST%20115")).body.pct).toBeNull();
    const q = await h.call("POST", "/api/study/quiz/next", { course: "HIST 115" });
    expect(q.status).toBe(200);
    expect(q.body.question).toContain("27 BC");
    expect(h.chatLog[0]!.user).toContain("Livia Drusus"); // the course page is the material
    const a = await h.call("POST", `/api/study/quiz/${q.body.id}/answer`, { answer: "Octavian became Augustus" });
    expect(a.body.grade).toBe("got");
    expect(a.body.readiness.pct).toBe(35); // 1 of 3 topics tested at 100%: 33% rounded to 5
    const results = await h.call("GET", "/api/study/quiz/results?course=HIST%20115");
    expect(results.body.results.length).toBe(1);
    expect(results.body.results[0].engine).toBe("nuc");
  });

  test("not_yet answers show up as weak spots", async () => {
    const h = await setup();
    await h.call("POST", "/api/study/quiz/record", { course: "HIST 115", topic: "The Civil Wars", question: "Who won Pharsalus?", grade: "not_yet", engine: "claude" });
    const r = await h.call("GET", "/api/study/readiness?course=HIST%20115");
    expect(r.body.pct).toBe(0);
    expect(r.body.weak).toEqual(["The Civil Wars"]);
  });

  test("without notes it says so, and Claude grading goes through the lead", async () => {
    const h = await makeStudy();
    h.course("ECON 101", "Econ");
    expect((await h.call("POST", "/api/study/quiz/next", { course: "ECON 101" })).body.error).toBe("no_notes");
    expect((await h.call("POST", "/api/study/quiz/next", { course: "ECON 101", engine: "claude" })).status).toBe(501);
  });
});

describe("routes and tools", () => {
  test("pace edit, estimate and reset", async () => {
    const h = await makeStudy();
    const id = addTask(h.db, { title: "Read Locke, Second Treatise ch. 5", sector: "study", course: "PHIL 1", kind: "dense", units_total: 25, units_done: 0 });
    let e = await h.call("GET", `/api/study/pace/estimate?task_id=${id}`);
    expect(e.body.minutes.range).toBe(true);
    expect(e.body.pace.key).toBe("Locke, Second Treatise");
    await h.call("PUT", "/api/study/pace", { course: "PHIL 1", kind: "dense", key: "Locke, Second Treatise", rate: 2.6 });
    const p = await h.call("GET", "/api/study/pace");
    const dense = p.body.kinds.find((k: any) => k.id === "dense");
    expect(dense.default_rate).toBe(3);
    expect(dense.rows[0].user_set).toBe(true);
    await h.call("POST", "/api/study/pace/reset", { course: "PHIL 1", kind: "dense", key: "Locke, Second Treatise" });
    e = await h.call("GET", `/api/study/pace/estimate?task_id=${id}`);
    expect(e.body.pace.user_set).toBe(false);
  });

  test("blocks over HTTP: start, stop, the calendar shows study-blocks", async () => {
    const h = await makeStudy();
    addTask(h.db, { title: "Read Locke, Second Treatise", sector: "study", course: "PHIL 1", kind: "dense", units_total: 40, units_done: 0, due_date: "2026-12-11" });
    await h.call("POST", "/api/study/plan/run", {});
    const plan = await h.call("GET", "/api/study/plan?days=7");
    const day = plan.body.days.find((d: any) => d.blocks.length);
    const b = day.blocks[0];
    h.clock.now = new Date(b.start).getTime();
    expect((await h.call("POST", `/api/study/blocks/${b.id}/start`, {})).body.block.status).toBe("running");
    expect((await h.call("GET", "/api/study/blocks/current")).body.block.id).toBe(b.id);
    h.clock.now += b.minutes * 60_000;
    const s = await h.call("POST", `/api/study/blocks/${b.id}/stop`, { minutes: 70 });
    expect(s.body.minutes).toBe(70);
    expect(s.body.learned).toBe(true);
    expect(s.body.pace.n).toBe(1);
    const ov = await h.call("GET", "/api/study/overview");
    expect(ov.body.courses).toBeDefined();
    expect(h.study.cal.bySource("study-block").length).toBeGreaterThan(0);
  });

  test("cross-site and non-JSON posts are refused", async () => {
    const h = await makeStudy();
    const r = await (await import("../src/study/index")).route(h.study, new Request("http://127.0.0.1:11500/api/study/plan/run", { method: "POST", headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "cross-site" }, body: "{}" }));
    expect(r!.status).toBe(403);
  });

  test("tools have names, schemas and handlers that call the API", async () => {
    expect(mcp.tools).toBe(tools);
    const names = tools.map(t => t.name);
    for (const n of ["plan_get", "pace_get", "course_get", "quiz_record", "readiness_get", "plan_rerun", "quiz_next", "quiz_answer"]) expect(names).toContain(n);
    for (const t of tools) { expect(t.inputSchema.type).toBe("object"); expect(typeof t.handler).toBe("function"); expect(t.description.length).toBeGreaterThan(20); }
    const calls: [string, unknown][] = [];
    const api = async (p: string, init?: unknown) => { calls.push([p, init]); return { ok: true }; };
    await tools.find(t => t.name === "course_get")!.handler({ code: "HIST 115" }, api);
    await tools.find(t => t.name === "plan_get")!.handler({ days: 7 }, api);
    await tools.find(t => t.name === "quiz_record")!.handler({ course: "HIST 115", question: "Q", grade: "got" }, api);
    expect(calls[0]![0]).toBe("/api/study/courses/HIST%20115");
    expect(calls[1]![0]).toBe("/api/study/plan?days=7");
    expect((calls[2]![1] as any).method).toBe("POST");
  });
});
