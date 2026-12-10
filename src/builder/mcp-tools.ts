// The Builder agents' tools, for `scripts/hub-mcp.ts --sector builder` (v1-leads) or the
// stand-alone scripts/builder-mcp.ts. Shape: { tools: [{ name, description, inputSchema, handler(args, api) }] }.
//
// Each handler runs inside the MCP stdio process that Claude Code starts for ONE agent, so who is
// calling comes from that process's environment (HUB_BUILDER_PROJECT, HUB_BUILDER_AGENT, set in the
// agent's MCP config), not from anything the model can type. The handler forwards to the hub's
// /api/builder/agent/<tool> route, which does the work and enforces the rules (hop cap, roles).
//
// `api` is whatever the host script offers: a function (path, {method, body}) -> parsed JSON, or an
// object with .post(path, body). With neither, the handler calls HUB_URL (default 127.0.0.1:11500) itself.

type Api = ((path: string, o?: { method?: string; body?: unknown }) => Promise<any>) | { post?: (path: string, body: unknown) => Promise<any> } | undefined;

async function post(api: Api, tool: string, args: Record<string, unknown>): Promise<any> {
  const body = {
    ...args,
    project: process.env.HUB_BUILDER_PROJECT ?? args.project,
    agent: process.env.HUB_BUILDER_AGENT ?? args.agent,
  };
  const path = `/api/builder/agent/${tool}`;
  let res: any;
  if (typeof api === "function") res = await api(path, { method: "POST", body });
  else if (api && typeof api.post === "function") res = await api.post(path, body);
  else {
    const base = (process.env.HUB_URL ?? "http://127.0.0.1:11500").replace(/\/+$/, "");
    const r = await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    res = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
  }
  if (res && typeof res === "object" && res.error) throw new Error(String(res.error));
  return res;
}
async function call(api: Api, tool: string, args: Record<string, unknown>): Promise<string> {
  const res = await post(api, tool, args);
  return typeof res === "string" ? res : JSON.stringify(res?.result ?? res);
}

// Claude Code's --permission-prompt-tool, offered only to sessions whose mode asks (HUB_BUILDER_ASKS in
// their MCP config). Claude Code calls it with { tool_name, input } before an action the mode won't
// run unasked, and wants { behavior: "allow", updatedInput } or { behavior: "deny", message } back.
// The hub puts an Allow card in front of the owner; this waits a while for their tap, then says no for now
// (the agent ends its turn and is woken when they answer), so a run never hangs on an empty room.
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
export async function permissionPrompt(args: any, api?: Api): Promise<string> {
  const toolName = String(args?.tool_name ?? args?.name ?? "");
  const input = args?.input && typeof args.input === "object" ? args.input : {};
  const answer = (reply: any) => JSON.stringify(reply?.behavior === "allow" ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: String(reply?.message ?? "Not allowed.") });
  try {
    let r = (await post(api, "permission_prompt", { tool_name: toolName, input }))?.result;
    if (r?.reply) return answer(r.reply);
    const id = r?.id;
    const wait = Number(process.env.HUB_PERMISSION_WAIT_MS ?? 120_000);
    const end = Date.now() + wait;
    while (Date.now() < end) {
      await sleep(Math.min(1500, Math.max(50, wait / 20)));
      r = (await post(api, "permission_status", { id }).catch(() => null))?.result;
      if (r?.reply) return answer(r.reply);
    }
    r = (await post(api, "permission_status", { id, give_up: true }))?.result;
    if (r?.reply) return answer(r.reply);
    return answer({ message: "Waiting on the owner: they have an Allow card for this in your thread. Don't do it another way. End your turn now (say what you're waiting on in a line); you're woken with their answer." });
  } catch (e) {
    return answer({ message: `Couldn't ask the owner (${(e as Error).message}). Don't do this now; tell them what you needed.` });
  }
}

const str = (description: string) => ({ type: "string", description });
type Tool = { name: string; description: string; inputSchema: Record<string, unknown>; handler: (args: any, api?: Api) => Promise<string> };
const mk = (name: string, description: string, properties: Record<string, unknown>, required: string[] = []): Tool => ({
  name, description, inputSchema: { type: "object", properties, required },
  handler: (args, api) => call(api, name, args ?? {}),
});

export const sector = "builder";

export const tools: Tool[] = [
  mk("send_to_agent", "Send a short message to another agent in this project (by id or name; the coordinator's id is \"coordinator\"). It wakes them, which costs a Claude run: send only when they must act, never just to acknowledge.",
    { to: str("agent id or name"), text: str("the message") }, ["to", "text"]),
  mk("report_to_coordinator", "Tell the coordinator you finished, are blocked, or have something it must know. Set done when your task is finished.",
    { text: str("the report"), done: { type: "boolean", description: "true when your task is finished" } }, ["text"]),
  mk("ask_owner", "Ask the owner a question only they can answer. It appears in your thread as a question card (with buttons if you give options), shows as 'waiting on you' on the Builder board and notifies them. After calling it, end your turn; you are woken when they answer.",
    { question: str("one clear question"), options: { type: "array", items: { type: "string" }, description: "2-4 short answer buttons, optional" }, detail: str("a sentence of context, optional") }, ["question"]),
  mk("project_tasks", "This project's to-do list (the owner's list for this project). action: list | add | update | done.",
    { action: { type: "string", enum: ["list", "add", "update", "done"] }, title: str("for add/update"), note: str("optional"), id: { type: "number", description: "task id, for update/done" }, owner: str("agent id who owns it, optional") }, ["action"]),
  mk("add_tile", "Put a small tile on this project's page. You fill in data only; the app draws it. Kinds and their data: checklist {items:[{text,done?}]} (1-8); progress {done,total,unit?}; countdown {label, at:\"YYYY-MM-DD\"}; note {text}; list {rows:[{label,value}]} (1-6); timer {label,mode:\"up\"|\"down\",seconds?}; focus {task,from:\"HH:MM\",to:\"HH:MM\"}; chart {style:\"spark\"|\"bars\",values:[numbers],labels?,unit?}; reading {title,range?,done?,total?,unit?}. Set asked_by_owner true only if the owner asked for it; otherwise it appears as a proposal they can Keep or dismiss.",
    { kind: str("tile kind"), title: str("tile title"), data: { type: "object", description: "the tile's data, in the shape for its kind" }, lifetime: { type: "string", enum: ["today", "until", "permanent"] }, until_date: str("YYYY-MM-DD for lifetime until"), asked_by_owner: { type: "boolean" } }, ["kind", "title", "data"]),
  mk("list_agents", "The team: each agent's id, name, role, status and current task.", {}),
  mk("read_thread", "Read the recent messages of an agent's thread in this project (the owner's conversation with them and what they were sent).",
    { agent: str("agent id or name, or \"coordinator\""), limit: { type: "number", description: "default 15" } }, ["agent"]),
  mk("open_thread", "Coordinator only. Open a thread on this project now (no approval needed): a helper with its own Claude session in this folder, shown to the owner as a thread they can open and steer. With a task it starts on it at once and reports back to you; without one it waits for instructions from the owner or you. At most 12 open threads.",
    { name: str("short name, e.g. \"Model Scout\""), role: str("one line: what this thread is for"), task: str("what to do first; leave out to wait for instructions"), model: { type: "string", enum: ["fable", "opus", "sonnet", "haiku"], description: "optional; default sonnet. The owner can change it." } }, ["name"]),
  mk("close_thread", "Coordinator only. Close (archive) a thread that is no longer needed: its work is done and reported (and merged or declined, for a branch), or the owner dropped it. It keeps its history and Claude session, and the owner can reopen it. Refused while it is working or has a question waiting on the owner.",
    { thread: str("the thread's agent id or name"), note: str("optional: one line on why, e.g. \"merged\"") }, ["thread"]),
  mk("notify_owner", "Send the owner a push notification on their phone and other devices, for something they'd want to know right away even with the app closed: a long job finished (\"build finished\", \"render done\", \"tests pass, merge card is up\"), or something broke. Not for routine progress (put that in your thread) and not to ask a question (use ask_owner). Tapping it opens your thread. Quiet hours hold it until morning unless urgent. At most 6 an hour.",
    { text: str("one short line, e.g. \"The build finished: all tests pass\""), title: str("optional short title; your name by default"), urgent: { type: "boolean", description: "true only if it can't wait until morning" } }, ["text"]),
  mk("share_artifact", "Show the owner something you made: a page or small app (.html), an SVG, Markdown, a Mermaid diagram (.mmd), a React component (.jsx), code, an image or a PDF. Make it ONE self-contained file in this project's folder with no network: inline its CSS, scripts and images (data: URLs); it runs walled off and can't load anything. It appears as a card in your thread, and the owner opens it beside the chat. After changing the file, share the same path again (with a short note) to add a new version instead of a new card. If you are a subagent (another agent started you with the Agent or Task tool), set made_by to \"subagent\".",
    { path: str("the file, relative to the project folder or absolute"), title: str("a short title, e.g. \"Dark pantry grid\""),
      kind: { type: "string", enum: ["html", "svg", "markdown", "mermaid", "react", "code", "image", "pdf"], description: "optional; from the file's extension if left out" },
      note: str("optional: one line on what this version changed"), made_by: str("\"subagent\" if a subagent is sharing it; leave out otherwise") }, ["path", "title"]),
  mk("propose_merge", "This app's own project only. Ask the owner to ship your branch: it posts the card \"Merge <branch> and restart the hub?\". Only their tap approves; the hub then merges, runs the tests and restarts only if they pass. Commit your work on the branch first.",
    { branch: str("the branch in your worktree"), summary: str("what changed, one or two sentences") }, ["branch", "summary"]),
];
if (process.env.HUB_BUILDER_ASKS === "1") tools.push({
  name: "permission_prompt",
  description: "Used by Claude Code itself to ask the owner before an action your permission mode doesn't allow on its own. Never call it yourself.",
  inputSchema: { type: "object", properties: { tool_name: str("the tool"), input: { type: "object" }, tool_use_id: str("the call") }, required: ["tool_name", "input"] },
  handler: permissionPrompt,
});

export default { sector, tools };
