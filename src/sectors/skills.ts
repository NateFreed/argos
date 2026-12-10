// Skills the sectors write for themselves (HUB-PLAN, Hermes idea 3). A lead drafts one with the
// draft_skill tool into ~/sectors/<id>/skills-drafts/<name>/SKILL.md; it is off until the owner taps
// Save, which moves it into ~/sectors/<id>/.claude/skills/ where Claude Code picks it up.
// Discard moves the draft aside (skills-drafts/.discarded/), so nothing is lost by a mis-tap.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addMessage } from "../threads";

export const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

export type SkillInfo = { name: string; description: string; state: "draft" | "saved"; createdAt: number; preview: string };

const drafts = (dir: string) => join(dir, "skills-drafts");
const saved = (dir: string) => join(dir, ".claude", "skills");

function readInfo(folder: string, name: string, state: SkillInfo["state"]): SkillInfo | null {
  const f = join(folder, name, "SKILL.md");
  if (!existsSync(f)) return null;
  const text = readFileSync(f, "utf8");
  const fm = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  const desc = fm ? /^description:\s*(.*)$/m.exec(fm[1]!)?.[1] ?? "" : "";
  const body = fm ? fm[2]! : text;
  return { name, description: desc.replace(/^["']|["']$/g, ""), state, createdAt: Math.round(statSync(f).mtimeMs), preview: body.trim().slice(0, 600) };
}

export function listSkills(sectorDir: string): { drafts: SkillInfo[]; saved: SkillInfo[] } {
  const read = (folder: string, state: SkillInfo["state"]) =>
    existsSync(folder) ? readdirSync(folder).filter(n => SKILL_NAME.test(n)).map(n => readInfo(folder, n, state)).filter((x): x is SkillInfo => !!x) : [];
  return { drafts: read(drafts(sectorDir), "draft"), saved: read(saved(sectorDir), "saved") };
}

const oneLine = (s: string) => s.replace(/[\r\n]+/g, " ").replace(/[\p{Cc}]/gu, "").trim();

export function writeDraft(sectorDir: string, name: string, description: string, body: string): { ok: true; path: string } | { error: string } {
  if (!SKILL_NAME.test(name)) return { error: "name must be lowercase letters, digits and dashes" };
  if (existsSync(join(saved(sectorDir), name))) return { error: `a saved skill is already called ${name}; pick another name` };
  const dir = join(drafts(sectorDir), name);
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  const file = join(dir, "SKILL.md");
  const text = `---\nname: ${name}\ndescription: ${JSON.stringify(oneLine(description).slice(0, 300))}\n---\n\n${body.trim()}\n`;
  writeFileSync(file, text, { mode: 0o644 });
  return { ok: true, path: file };
}

export function saveSkill(sectorDir: string, name: string): { ok: true } | { error: string; status: number } {
  if (!SKILL_NAME.test(name)) return { error: "bad_name", status: 400 };
  const from = join(drafts(sectorDir), name);
  if (!existsSync(join(from, "SKILL.md"))) return { error: "no_such_draft", status: 404 };
  mkdirSync(saved(sectorDir), { recursive: true, mode: 0o755 });
  const to = join(saved(sectorDir), name);
  if (existsSync(to)) {
    mkdirSync(join(drafts(sectorDir), ".replaced"), { recursive: true });
    renameSync(to, join(drafts(sectorDir), ".replaced", `${name}-${Date.now()}`));
  }
  renameSync(from, to);
  return { ok: true };
}

export function discardSkill(sectorDir: string, name: string): { ok: true } | { error: string; status: number } {
  if (!SKILL_NAME.test(name)) return { error: "bad_name", status: 400 };
  const from = join(drafts(sectorDir), name);
  if (!existsSync(from)) return { error: "no_such_draft", status: 404 };
  mkdirSync(join(drafts(sectorDir), ".discarded"), { recursive: true });
  renameSync(from, join(drafts(sectorDir), ".discarded", `${name}-${Date.now()}`));
  return { ok: true };
}

/** The draft_skill tool: write the draft, then ask the owner in the sector's thread (Save / Not now). */
export async function draftSkillAndAsk(sector: string, sectorDir: string, name: string, description: string, body: string, sectorName: string): Promise<{ ok: true; path: string } | { error: string }> {
  const r = writeDraft(sectorDir, name, description, body);
  if ("error" in r) return r;
  if (sector === "secretary" || sector === "study") {
    addMessage(sector, {
      role: "agent", author: sectorName, engine: "claude", wake: false, kind: "question",
      text: `Save this as a skill? "${oneLine(description).slice(0, 200)}" (${name})`,
      meta: { skill: { sector, name }, options: ["Save", "Not now"], actions: { Save: `/api/sectors/${sector}/skills/${name}/save`, "Not now": `/api/sectors/${sector}/skills/${name}/discard` } },
    });
  }
  return r;
}
