// An extension tool for tests (loaded through HUB_EXTRA_MCP_TOOLS): runs in the MCP process.
export const tools = [
  {
    name: "who_am_i",
    description: "Says which agent's MCP process ran it, and how many open tasks the hub has.",
    inputSchema: { type: "object", properties: {} },
    async handler(_args: unknown, api: (path: string, o?: { method?: string; body?: unknown }) => Promise<any>) {
      const r = await api("/api/tasks?status=open");
      return `agent=${process.env.HUB_BUILDER_AGENT ?? "none"} tasks=${r.tasks.length}`;
    },
  },
  { name: "Bad Name", description: "skipped", handler: () => "x" },
];
