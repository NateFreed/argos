// The sector leads: who they are, where they work, and exactly what each may touch.
//
// Folders (all can be moved with environment variables, which dev copies and tests do):
//   HUB_SECTORS_DIR   <data>/sectors     one working folder per lead: CLAUDE.md, skills, drafts
//   HUB_NOTEBOOK_DIR  <data>/notebook    the shared notebook (INDEX.md first), its own git repo
//   HUB_STUDY_OUT_DIR <data>/study-out   the only place the Study lead may write
//   HUB_DROP_DIR      <data>/Drop        Drop's files
//   (<data> is $XDG_DATA_HOME/argos, ~/.local/share/argos; see userFolders in src/config.ts)
//   HUB_SCHOOL_DIR    ~/School if it exists: your school folder, course files included (Study reads it)

import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { userFolders } from "../config";

export type LeadId = "secretary" | "study";
export const LEADS: LeadId[] = ["secretary", "study"];
export const ALL_SECTORS = ["secretary", "study", "builder"] as const;
export type SectorId = (typeof ALL_SECTORS)[number];

export type Paths = {
  sectorsDir: string;
  notebookDir: string;
  studyOutDir: string;
  schoolDir: string | null;
  /** Where the hub keeps its private files (the MCP configs with the agent tokens). */
  dataDir: string;
  /** Drop's folder (HUB_DROP_DIR): files the owner sends a sector land in <dropDir>/<sector>/, readable by that lead. */
  dropDir?: string;
};

export function sectorPaths(dataDir: string, env: Record<string, string | undefined> = process.env): Paths {
  const home = env.HOME || homedir();
  const school = env.HUB_SCHOOL_DIR || join(home, "School");
  const f = userFolders(env);
  return {
    sectorsDir: f.sectors,
    notebookDir: f.notebook,
    studyOutDir: f.studyOut,
    schoolDir: existsSync(school) ? school : null,
    dataDir,
    dropDir: f.drop,
  };
}

export const sectorDir = (p: Paths, id: string) => join(p.sectorsDir, id);

export type SectorDef = {
  id: LeadId;
  thread: string;
  /** Default display name; Settings may rename it. */
  name: string;
  mission: string;
  /** Notebook rules files this lead follows (relative to the notebook). */
  rules: string[];
};

export const SECTORS: Record<LeadId, SectorDef> = {
  secretary: {
    id: "secretary",
    thread: "secretary",
    name: "Secretary",
    mission:
      "You lead the Secretary sector: The owner's email, calendar, deadlines, to-do list and briefs. Local models on the box sort mail and collect " +
      "assignments; you are called when something needs judgment: a reply worth drafting, a conflict, a question only the owner can answer, a job from another sector.",
    rules: ["rules/email.md", "rules/brief.md", "rules/planning.md", "rules/writing.md"],
  },
  study: {
    id: "study",
    thread: "study",
    name: "Study",
    mission:
      "You lead the Study sector: The owner's school helper. You know their assignments, deadlines, course files and their own work; you plan study, " +
      "explain, quiz them, review their drafts, and make study artifacts, documents or slides when they ask. No email, no code.",
    rules: ["rules/studying.md", "rules/planning.md", "rules/writing.md"],
  },
};

export type Profile = {
  permissionMode: "default";
  /** Built-in tools that exist at all in the run (--tools). */
  tools: string[];
  allowedTools: string[];
  disallowedTools: string[];
  addDirs: string[];
};

/** A Claude Code permission rule for an absolute path ("//" + path means absolute). */
const abs = (p: string) => "/" + p.replace(/\/+$/, "");

const ALWAYS_DENIED = ["Bash", "WebFetch", "WebSearch", "NotebookEdit", "Agent", "Task"];

/** The exact permissions each lead runs with. `hubTools` are this sector's MCP tool names (without the mcp__hub__ prefix). */
export function profile(id: LeadId, p: Paths, hubTools: string[]): Profile {
  const own = sectorDir(p, id);
  const mcp = hubTools.map(t => `mcp__hub__${t}`);
  // Files the owner sends this sector (pasted images, attachments) land in <Drop>/<sector>/: it may read them.
  const dropped = p.dropDir ? join(p.dropDir, id) : null;
  if (dropped) try { mkdirSync(dropped, { recursive: true, mode: 0o755 }); } catch { /* Drop makes it on the first file */ }
  const seeDrops = dropped ? [`Read(${abs(dropped)}/**)`] : [];
  const dropDirs = dropped && existsSync(dropped) ? [dropped] : [];
  if (id === "secretary") {
    // Read only the notebook and its own folder; nothing else built in. No shell, no writing, no web.
    return {
      permissionMode: "default",
      tools: ["Read", "Skill"],
      allowedTools: [`Read(${abs(p.notebookDir)}/**)`, `Read(${abs(own)}/**)`, ...seeDrops, "Skill", ...mcp],
      disallowedTools: [...ALWAYS_DENIED, "Write", "Edit"],
      addDirs: [...[p.notebookDir].filter(d => existsSync(d)), ...dropDirs],
    };
  }
  // Study: reads the notebook and the school folder; writes only under study-out.
  const readDirs = [p.notebookDir, ...(p.schoolDir ? [p.schoolDir] : []), p.studyOutDir, own];
  return {
    permissionMode: "default",
    tools: ["Read", "Glob", "Grep", "Write", "Edit", "Skill"],
    allowedTools: [
      ...readDirs.map(d => `Read(${abs(d)}/**)`), ...seeDrops,
      `Write(${abs(p.studyOutDir)}/**)`, `Edit(${abs(p.studyOutDir)}/**)`,
      "Skill", ...mcp,
    ],
    disallowedTools: [...ALWAYS_DENIED],
    addDirs: [...[p.notebookDir, ...(p.schoolDir ? [p.schoolDir] : []), p.studyOutDir].filter(d => existsSync(d)), ...dropDirs],
  };
}
