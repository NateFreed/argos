// Claude Code's permission modes for a session the hub runs, kept apart from any one sector so
// every session that gets a picker shares the same list, checks, words and run flags.
//
// Builder threads and coordinators each store one (bypass permissions by default).
// The sector leads still run "default" (dontAsk with allow-lists, see run.ts) and aren't wired to
// this yet; the owner expects to give them more room later, which should need only a column, a route and
// the picker (public/core/modes.js), not changes here.

export type SessionMode = "bypassPermissions" | "auto" | "acceptEdits" | "manual" | "plan";
export const SESSION_MODES: readonly SessionMode[] = ["bypassPermissions", "auto", "acceptEdits", "manual", "plan"];
export const DEFAULT_MODE: SessionMode = "bypassPermissions";
export const isSessionMode = (v: unknown): v is SessionMode => (SESSION_MODES as readonly unknown[]).includes(v);
/** Lower-case, for sentences ("Build (bypass permissions)"). The page's labels are in public/core/modes.js. */
export const MODE_LABEL: Record<SessionMode, string> = { bypassPermissions: "bypass permissions", auto: "auto", acceptEdits: "accept edits", manual: "ask permissions", plan: "plan" };

/** Every mode but bypass may stop to ask, so its runs need a prompt tool that puts the question to the owner. */
export const modeAsks = (m: SessionMode) => m !== "bypassPermissions";

/** One line for the session's system prompt: what its mode means for how it works. */
export function modePromptNote(m: SessionMode): string {
  switch (m) {
    case "auto": return "Permission mode: auto. Claude Code's checker approves safe actions and blocks risky ones; when something is blocked, say so and find another way or ask the owner.";
    case "acceptEdits": return "Permission mode: accept edits. File edits go through; other actions (most commands, the web) put an Allow card in front of the owner. If one comes back as \"waiting on the owner\", end your turn: you're woken with their answer.";
    case "manual": return "Permission mode: ask permissions. Edits and commands put an Allow card in front of the owner. If one comes back as \"waiting on the owner\", end your turn: you're woken with their answer. Batch your changes so they aren't asked one small step at a time.";
    case "plan": return "Permission mode: plan. Read, explore and write a plan; make no changes. When the plan is ready, present it (ExitPlanMode if you have it); the owner approves it or asks for changes.";
    default: return "";
  }
}

// ---- what an Allow card says about one tool call

export const EDIT_TOOLS: ReadonlySet<string> = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
const toolName = (tool: string) => tool.replace(/^mcp__/, "").replace(/__/g, " › ");

/** A short verb phrase ("run a command") and the detail the owner needs to decide (the command, the file, the plan). */
export function permissionSummary(tool: string, input: Record<string, unknown>): { label: string; detail: string } {
  const s = (v: unknown, n = 300) => (typeof v === "string" ? v.slice(0, n) : "");
  switch (tool) {
    case "Bash": return { label: "run a command", detail: s(input.command, 600) };
    case "Write": return { label: "write a file", detail: s(input.file_path) };
    case "Edit": case "MultiEdit": return { label: "edit a file", detail: s(input.file_path) };
    case "NotebookEdit": return { label: "edit a notebook", detail: s(input.notebook_path) };
    case "WebFetch": return { label: "open a web page", detail: s(input.url) };
    case "WebSearch": return { label: "search the web", detail: s(input.query) };
    case "ExitPlanMode": return { label: "start building", detail: s(input.plan, 4000) };
    default: return { label: `use ${toolName(tool)}`, detail: JSON.stringify(input ?? {}).slice(0, 300) };
  }
}
/** "Allow all …" covers a family: the edit tools together, any other tool on its own. */
export const familyOf = (tool: string) => EDIT_TOOLS.has(tool) ? "edit" : tool;
export const familyNoun = (tool: string) => tool === "Bash" ? "commands" : EDIT_TOOLS.has(tool) ? "file edits" : tool === "WebFetch" ? "web pages" : tool === "WebSearch" ? "web searches" : toolName(tool);
