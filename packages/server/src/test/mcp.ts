import { z } from "zod";

const requestSchema = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z
    .looseObject({
      name: z.string().optional(),
      arguments: z.record(z.string(), z.unknown()).optional(),
      protocolVersion: z.string().optional(),
    })
    .optional(),
});

const object = (properties: Record<string, object> = {}) => ({ type: "object", properties });

const TOOLS = [
  {
    name: "list_issues",
    description: "Issues, optionally by state.",
    inputSchema: object({ state: { type: "string" } }),
    annotations: { readOnlyHint: true },
  },
  {
    name: "count_issues",
    description: "Number of issues as JSON text.",
    inputSchema: object(),
    annotations: { readOnlyHint: true },
  },
  {
    name: "broken",
    description: "Always fails.",
    inputSchema: object(),
    annotations: { readOnlyHint: true },
  },
  {
    name: "close_issue",
    description: "Closes an issue.",
    inputSchema: object({ id: { type: "number" } }),
  },
  { name: "unmarked", description: "Says nothing about writing.", inputSchema: object() },
];

/**
 * A small issue tracker as a real MCP server over Streamable HTTP, for tests that must cross the
 * transport: read-only, writing, failing and unannotated tools, and a log of what actually ran.
 */
export function startMcpServer(port = 0) {
  const issues = [
    { id: 1, title: "Login fails", state: "open" },
    { id: 2, title: "Slow search", state: "open" },
    { id: 3, title: "Typo", state: "closed" },
  ];
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  /** Awaited by every call, so a test can hold calls open. */
  const hold: { until?: Promise<void> } = {};

  function callTool(name: string | undefined, args: Record<string, unknown>) {
    const text = (value: unknown) => [{ type: "text", text: JSON.stringify(value) }];
    switch (name) {
      case "list_issues": {
        const items = issues.filter((issue) => !args.state || issue.state === args.state);
        return { content: text({ items }), structuredContent: { items } };
      }
      case "count_issues":
        return { content: text({ total: issues.length }) };
      case "close_issue": {
        const issue = issues.find((entry) => entry.id === args.id);
        if (issue) issue.state = "closed";
        return { content: text({ closed: issue !== undefined }) };
      }
      case "broken":
        return { content: [{ type: "text", text: "tracker offline" }], isError: true };
      default:
        return { content: text({}) };
    }
  }

  const server = Bun.serve({
    port,
    async fetch(request) {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const { id, method, params } = requestSchema.parse(await request.json());
      if (id === undefined) return new Response(null, { status: 202 });
      const reply = (result: object) => Response.json({ jsonrpc: "2.0", id, result });
      if (method === "initialize") {
        return reply({
          protocolVersion: params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "tracker", version: "1" },
        });
      }
      if (method === "tools/list") return reply({ tools: TOOLS });
      if (method === "tools/call") {
        const args = params?.arguments ?? {};
        calls.push({ name: params?.name ?? "", args });
        await hold.until;
        return reply(callTool(params?.name, args));
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "Method not found" },
      });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/mcp`,
    calls,
    issues,
    hold,
    stop: () => server.stop(true),
  };
}

export type TestMcpServer = ReturnType<typeof startMcpServer>;
