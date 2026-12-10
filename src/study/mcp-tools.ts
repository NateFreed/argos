// Tools for the Study lead (and anyone working in the Study sector), loaded by scripts/hub-mcp.ts
// for `--sector study`. Each handler gets its arguments and `api`, a function that calls the
// hub's own HTTP API on 127.0.0.1 and returns the parsed JSON (throwing on an error status):
//     api("/api/study/plan?days=7")                       GET
//     api("/api/study/plan/run", { method: "POST", body: {} })
// Handlers return plain JSON-able objects; the MCP server turns them into text content.
// Shape: export default { tools: [{ name, description, inputSchema, handler(args, api) }] }.

export type ToolApi = (path: string, init?: { method?: string; body?: unknown }) => Promise<any>;
export type StudyTool = {
  name: string; description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[]; additionalProperties?: boolean };
  handler: (args: Record<string, any>, api: ToolApi) => Promise<unknown>;
};

const post = (body: unknown = {}) => ({ method: "POST", body });
const q = (o: Record<string, string | number | undefined | null>) => {
  const p = Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== "").map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join("&");
  return p ? `?${p}` : "";
};
const code = (c: unknown) => encodeURIComponent(String(c ?? ""));

export const tools: StudyTool[] = [
  {
    name: "plan_get",
    description: "The owner's plan for the next days: focus blocks per day (study work, with minutes, units and why), flexible errands the planner placed (with place), warnings about weeks that overflow, and tasks it could not place (and whether the owner was asked). Read this before answering anything about what they should do when.",
    inputSchema: { type: "object", properties: { days: { type: "number", description: "How many days ahead, 1 to 60. Default 14." } } },
    handler: (a, api) => api(`/api/study/plan${q({ days: a.days })}`),
  },
  {
    name: "plan_rerun",
    description: "Run the planner now (it also reruns by itself when tasks, deadlines, the calendar or the typical week change). Local job, no model. Use after you add or change tasks.",
    inputSchema: { type: "object", properties: {} },
    handler: (_a, api) => api("/api/study/plan/run", post()),
  },
  {
    name: "study_overview",
    description: "Today in Study: blocks today with the reason for each, free time left, deadlines in the next 14 days with readiness for tests, courses, warnings.",
    inputSchema: { type: "object", properties: {} },
    handler: (_a, api) => api("/api/study/overview"),
  },
  {
    name: "pace_get",
    description: "How long things take the owner: for each kind of material (dense philosophy, textbook, articles, fiction, problem sets, essay writing, flashcards) the default minutes per unit and the learned rows per book or author, each with its range, how many sessions it rests on and whether the owner set it themselves.",
    inputSchema: { type: "object", properties: {} },
    handler: (_a, api) => api("/api/study/pace"),
  },
  {
    name: "pace_estimate",
    description: "How long some work will take them, as a range in minutes. Give task_id, or course + kind + key (the book or author) + units.",
    inputSchema: { type: "object", properties: { task_id: { type: "number" }, course: { type: "string" }, kind: { type: "string", description: "dense, textbook, articles, fiction, problems, essay or flashcards" }, key: { type: "string" }, units: { type: "number" } } },
    handler: (a, api) => api(`/api/study/pace/estimate${q({ task_id: a.task_id, course: a.course, kind: a.kind, key: a.key, units: a.units })}`),
  },
  {
    name: "courses_list",
    description: "The owner's courses: code, name, whether it's active, next deadline, open tasks, readiness, and whether a course page exists in the notebook.",
    inputSchema: { type: "object", properties: {} },
    handler: (_a, api) => api("/api/study/courses"),
  },
  {
    name: "course_get",
    description: "One course: its page from ~/notebook/courses (syllabus summary, grading, professor, what's been covered, weak spots, materials), deadlines with where each came from, tests with readiness, recent quiz results and open tasks. If no page exists yet, note.exists is false; POST /courses/:code/draft starts one from the calendar (note.draft is true until the owner edits it).",
    inputSchema: { type: "object", properties: { code: { type: "string", description: "e.g. HIST 115" } }, required: ["code"] },
    handler: (a, api) => api(`/api/study/courses/${code(a.code)}`),
  },
  {
    name: "course_note_add",
    description: "Add one line to a course page under \"covered\" (what's been covered) or \"weak\" (weak spots). Keep it to one short line. Only when the page exists.",
    inputSchema: { type: "object", properties: { code: { type: "string" }, section: { type: "string", enum: ["covered", "weak"] }, text: { type: "string" } }, required: ["code", "section", "text"] },
    handler: (a, api) => api(`/api/study/courses/${code(a.code)}/notes`, post({ section: a.section, text: a.text })),
  },
  {
    name: "readiness_get",
    description: "How ready the owner is, per course (\"about 40% ready\"), from their recorded quiz answers weighted to the course topics, with the weak topics. pct is null until they have answered something; say so rather than guessing.",
    inputSchema: { type: "object", properties: { course: { type: "string", description: "Leave out for every course." } } },
    handler: (a, api) => api(`/api/study/readiness${q({ course: a.course })}`),
  },
  {
    name: "quiz_next",
    description: "Have the local model write one quiz question from a course's notes. Returns {id, question, topic}. Ask it to the owner, then pass their answer to quiz_answer.",
    inputSchema: { type: "object", properties: { course: { type: "string" }, topic: { type: "string" } }, required: ["course"] },
    handler: (a, api) => api("/api/study/quiz/next", post({ course: a.course, topic: a.topic })),
  },
  {
    name: "quiz_answer",
    description: "Grade the owner's answer to a question from quiz_next with the local model and record it. Returns the grade (got, almost, not_yet), one sentence of feedback and the new readiness.",
    inputSchema: { type: "object", properties: { question_id: { type: "number" }, answer: { type: "string" } }, required: ["question_id", "answer"] },
    handler: (a, api) => api(`/api/study/quiz/${Number(a.question_id)}/answer`, post({ answer: a.answer })),
  },
  {
    name: "quiz_record",
    description: "Record a quiz result you asked and graded yourself (engine claude if you did the grading). Grades: got, almost, not_yet. Updates readiness.",
    inputSchema: { type: "object", properties: { course: { type: "string" }, topic: { type: "string" }, question: { type: "string" }, answer: { type: "string" }, grade: { type: "string", enum: ["got", "almost", "not_yet"] }, feedback: { type: "string" }, engine: { type: "string", enum: ["nuc", "claude"] } }, required: ["course", "question", "grade"] },
    handler: (a, api) => api("/api/study/quiz/record", post({ course: a.course, topic: a.topic, question: a.question, answer: a.answer, grade: a.grade, feedback: a.feedback, engine: a.engine })),
  },
  {
    name: "pace_set",
    description: "Set a pace rate the owner told you (minutes per unit) for one book or author. Learning resumes from it after their next block.",
    inputSchema: { type: "object", properties: { course: { type: "string" }, kind: { type: "string" }, key: { type: "string" }, rate: { type: "number", description: "minutes per unit" } }, required: ["kind", "key", "rate"] },
    handler: (a, api) => api("/api/study/pace", { method: "PUT", body: { course: a.course ?? "", kind: a.kind, key: a.key, rate: a.rate } }),
  },
];

export default { tools };
