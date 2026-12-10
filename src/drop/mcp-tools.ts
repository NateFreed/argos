// The drop_file tool for agents (the hub's MCP server, scripts/hub-mcp.ts, lists these).
// `api(path, {method, body})` is the server's HTTP helper (parsed JSON, throws on error); when
// none is given the tool calls the hub on 127.0.0.1 itself. The hub checks the path: only the
// agents' working folders and ~/Drop, nothing hidden, nothing that looks like a key.

type Api = (path: string, init?: { method?: string; body?: unknown }) => Promise<unknown>;

async function viaFetch(path: string, init: { method?: string; body?: unknown } = {}): Promise<unknown> {
  const port = Number(process.env.HUB_PORT || 11500);
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: init.method ?? "GET",
    headers: { "Content-Type": "application/json" },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `HTTP ${res.status}`);
  return data;
}

export const tools = [
  {
    name: "drop_file",
    description:
      "Hand the owner a file you made (a PDF, an export, a draft, a screenshot, a build artifact). It is copied into their Drop inbox on the app, with a \"new\" badge, so they can preview it and save or share it from their phone. Only files inside your working folders can be sent. Say in the note what it is.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path of the file you made, absolute or relative to your working folder." },
        note: { type: "string", description: "One short line: what the file is, e.g. \"report v3, with the charts\"." },
      },
      required: ["path"],
      additionalProperties: false,
    },
    async handler(args: { path?: unknown; note?: unknown; author?: unknown }, api?: Api): Promise<string> {
      if (typeof args?.path !== "string" || !args.path) throw new Error("path is required");
      const call = api ?? viaFetch;
      const body: Record<string, unknown> = { path: args.path, cwd: process.cwd() };
      if (typeof args.note === "string") body.note = args.note;
      const author = typeof args.author === "string" ? args.author : process.env.HUB_BUILDER_AGENT; // set for a Builder agent's MCP process
      if (author) body.author = author;
      const { file } = (await call("/api/drop/from-box", { method: "POST", body })) as { file: { name: string; size: number } };
      return `Sent ${file.name} (${file.size} bytes) to the owner's Drop inbox.`;
    },
  },
];

export default { tools };
