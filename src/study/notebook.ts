// Course pages: ~/notebook/courses/<code>.md (HIST-115.md). One page per course: syllabus summary,
// grading, professor, what's been covered, weak spots, materials. Pages start empty; asked to,
// the box writes a first draft from what the calendar knows (class times, deadlines), marked as
// a draft so it's never mistaken for the owner's own notes, for them or an agent to fill in.

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const notebookDir = () => process.env.HUB_NOTEBOOK || join(process.env.HOME || homedir(), "notebook");
const slug = (code: string) => code.trim().replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
export const validCode = (code: string) => /^[A-Za-z0-9][A-Za-z0-9 _-]{1,30}$/.test(code);
export const coursePath = (code: string) => join(notebookDir(), "courses", `${slug(code)}.md`);

export const SECTIONS = ["Syllabus summary", "Grading", "Professor", "What's been covered", "Weak spots", "Materials"] as const;

export type CourseNote = {
  exists: boolean; draft: boolean; markdown: string; updatedAt: number | null;
  summary: string; grading: string; professor: string; covered: string[]; weak: string[]; materials: string;
};

export function parseNote(md: string): Omit<CourseNote, "exists" | "updatedAt"> {
  const draft = /<!--\s*draft/i.test(md);
  const body = md.replace(/<!--[\s\S]*?-->/g, "");
  const secs = new Map<string, string>();
  let cur = "";
  for (const line of body.split("\n")) {
    const m = /^##\s+(.+?)\s*$/.exec(line);
    if (m) { cur = m[1]!.toLowerCase().replace(/[’]/g, "'"); secs.set(cur, ""); continue; }
    if (cur) secs.set(cur, (secs.get(cur) ?? "") + line + "\n");
  }
  const get = (k: string) => (secs.get(k.toLowerCase()) ?? "").trim();
  const list = (k: string) => get(k).split("\n").filter(l => /^\s*[-*]\s+/.test(l)).map(l => l.replace(/^\s*[-*]\s+/, "").trim()).filter(Boolean);
  return { draft, markdown: md, summary: get("Syllabus summary"), grading: get("Grading"), professor: get("Professor"),
    covered: list("What's been covered"), weak: list("Weak spots"), materials: get("Materials") };
}

export function readCourseNote(code: string): CourseNote {
  const p = coursePath(code);
  if (!existsSync(p)) return { exists: false, draft: false, markdown: "", updatedAt: null, summary: "", grading: "", professor: "", covered: [], weak: [], materials: "" };
  const md = readFileSync(p, "utf8");
  return { exists: true, updatedAt: statSync(p).mtimeMs, ...parseNote(md) };
}

/** Adds a bullet under "What's been covered" or "Weak spots" (creating the page's section if needed). */
export function appendNote(code: string, section: "covered" | "weak", text: string, now = Date.now()): boolean {
  const p = coursePath(code);
  if (!existsSync(p)) return false;
  const head = section === "covered" ? "What's been covered" : "Weak spots";
  const line = `- ${text.replace(/\s+/g, " ").trim().slice(0, 300)}`;
  let md = readFileSync(p, "utf8");
  const re = new RegExp(`(^##\\s+${head.replace(/'/g, "['’]")}\\s*\\n)([\\s\\S]*?)(?=^##\\s|$(?![\\s\\S]))`, "mi");
  if (re.test(md)) md = md.replace(re, (_m, h: string, rest: string) => `${h}${rest.replace(/\n+$/, "")}\n${line}\n\n`);
  else md = `${md.replace(/\n+$/, "")}\n\n## ${head}\n${line}\n`;
  writeFileSync(p, md);
  void now;
  return true;
}

// ---------- a first draft from the calendar ----------

export type DraftFacts = {
  /** "Mon, Wed 10:00–11:15 · Room 204": when the class meets, from the class feed. */
  meetings: string[];
  /** "Jan 11: Essay 1": what's due, from the deadline list. */
  deadlines: string[];
};
export type DraftDeps = { now: number; box: string; facts: DraftFacts };

/** Writes a draft course page from what the calendar knows. Never overwrites a page unless asked. */
export function draftCourse(code: string, name: string | null, d: DraftDeps, replace = false): "written" | "exists" {
  const p = coursePath(code);
  if (existsSync(p) && !replace) return "exists";
  const one = (s: string) => s.replace(/[\r\n]+/g, " ").trim().slice(0, 200);
  const when = new Date(d.now).toISOString().slice(0, 10);
  const facts = [
    ...(d.facts.meetings.length ? ["Meets:", ...d.facts.meetings.slice(0, 8).map(m => `- ${one(m)}`), ""] : []),
    ...(d.facts.deadlines.length ? ["On the calendar:", ...d.facts.deadlines.slice(0, 12).map(m => `- ${one(m)}`), ""] : []),
  ];
  const md = [
    `# ${code}${name ? ` · ${one(name)}` : ""}`,
    `<!-- draft: started by the ${d.box} from the calendar on ${when}. Edit freely; delete this line once it's yours. -->`,
    "",
    "## Syllabus summary", ...(facts.length ? facts : ["Not written yet.", ""]),
    "## Grading", "Not written yet.", "",
    "## Professor", "Not written yet.", "",
    "## What's been covered", "_Nothing yet._", "",
    "## Weak spots", "_None recorded yet. Quiz me fills this in._", "",
    "## Materials", "_None listed yet._", "",
  ].join("\n");
  mkdirSync(join(notebookDir(), "courses"), { recursive: true });
  if (existsSync(p)) renameSync(p, `${p}.bak`);
  writeFileSync(p, md);
  return "written";
}
