import type { MCPClient } from "@ai-sdk/mcp";
import { asSchema, type ToolSet } from "ai";
import { toolNamePrefix, uniqueToolName } from "contracts/chatroom/tools";
import { asc, eq } from "drizzle-orm";

import { mcpServers } from "platform/db/schema/tools";
import type { Database } from "platform/ports/types";
import type { DashboardTool } from "./program";

/**
 * The names dashboards call a workspace's MCP servers by, by server id. They are the same prefixes
 * Code Mode uses, but numbered over every server of the workspace instead of a chat's selection,
 * because a saved program must mean the same server whoever opens it. Renaming a server changes
 * its name here, like it does for Code Mode.
 */
export async function dashboardServerNames(
  db: Database,
  workspaceId: string,
): Promise<Map<string, string>> {
  const rows = await db
    .select({ id: mcpServers.id, name: mcpServers.name })
    .from(mcpServers)
    .where(eq(mcpServers.workspaceId, workspaceId))
    .orderBy(asc(mcpServers.createdAt), asc(mcpServers.id));
  const taken: Record<string, true> = {};
  const names = new Map<string, string>();
  for (const row of rows) {
    const name = uniqueToolName(taken, toolNamePrefix(row.name));
    taken[name] = true;
    names.set(row.id, name);
  }
  return names;
}

/** What dashboards read from a tool `MCPClient.tools()` returns. */
type ServerTool = Pick<ToolSet[string], "description" | "inputSchema"> & {
  metadata?: { annotations?: { readOnlyHint?: boolean } };
};

/** The tools of a connected server as dashboards call them. Only an explicit hint makes one readable. */
export async function dashboardServerTools(
  client: Pick<MCPClient, "callTool">,
  server: string,
  tools: Record<string, ServerTool>,
): Promise<DashboardTool[]> {
  return Promise.all(
    Object.entries(tools).map(async ([name, definition]) => ({
      name: `${server}.${name}`,
      description: typeof definition.description === "string" ? definition.description : undefined,
      inputSchema: (await asSchema(definition.inputSchema).jsonSchema) as Record<string, unknown>,
      readOnly: definition.metadata?.annotations?.readOnlyHint === true,
      call: (args: Record<string, unknown>, signal: AbortSignal) =>
        client.callTool({ name, arguments: args, options: { signal } }),
    })),
  );
}
