import { createMCPClient } from "@ai-sdk/mcp";
import { McpToolError } from "@openuidev/lang-core";
import { TRPCError } from "@trpc/server";
import {
  dashboardApproveSchema,
  dashboardRunSchema,
  MAX_RUNNING_DASHBOARD_CALLS,
} from "contracts/chatroom/dashboards";
import { eq } from "drizzle-orm";
import { sha256, toBase64Url, utf8 } from "radium-crypto";
import { z } from "zod";

import { newId } from "platform/db/id";
import { mcpServers } from "platform/db/schema/tools";
import { defineScript, type Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import { takeRateLimit } from "platform/rate-limit/limits";
import type { SecretStore } from "platform/secrets/store";
import { type ResolvedMcpServer, resolveMcpServer } from "../tools/resolve";
import { dashboardProcedure } from "./access";
import { toolData } from "./program";
import { dashboardServerNames, dashboardServerTools } from "./servers";

/*
 * Live data of an open dashboard. The server cannot read the sealed program, so it does not check
 * that a call appears in it: every call is a request of the viewer with untrusted arguments, held
 * to what the viewer could do with the same tool from a chat. Results are never stored.
 */

/** Longest one call may take, connecting included. */
const CALL_TIMEOUT_MS = 30_000;
/** How long an approved mutation may wait before it runs. */
const APPROVAL_TTL_MS = 60_000;

/** A slot frees itself after its deadline, so a crashed process cannot lock a viewer out. */
const TAKE_SLOT = defineScript(`
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[2]) then return 0 end
redis.call('ZADD', KEYS[1], now + tonumber(ARGV[3]), ARGV[1])
redis.call('PEXPIRE', KEYS[1], ARGV[3])
return 1
`);

async function withSlot<T>(kv: Kv, userId: string, run: () => Promise<T>): Promise<T> {
  const key = `dashboard:running:${userId}`;
  const id = newId();
  const taken = await kv.eval(
    TAKE_SLOT,
    [key],
    [id, String(MAX_RUNNING_DASHBOARD_CALLS), String(CALL_TIMEOUT_MS + 5_000)],
  );
  if (taken !== 1) {
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: "Too many dashboard requests are running. Try again in a moment.",
    });
  }
  try {
    return await run();
  } finally {
    await kv.command("ZREM", [key, id]);
  }
}

type ToolCall = z.output<typeof dashboardApproveSchema>;

/** JSON with sorted keys, so the same arguments hash the same whatever order they were built in. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) =>
    entry && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : 1)))
      : entry,
  );
}

async function approvalHash(viewer: string, dashboard: string, call: ToolCall): Promise<string> {
  const { server, tool, args } = call;
  return toBase64Url(await sha256(utf8(canonicalJson([viewer, dashboard, server, tool, args]))));
}

const approvalKey = (token: string) => `dashboard:approval:${token}`;

/** Refuses anything but the exact call its viewer just approved, and spends the approval. */
async function spendApproval(kv: Kv, token: string, hash: string): Promise<void> {
  if ((await kv.command("GETDEL", [approvalKey(token)])) !== hash) {
    throw new TRPCError({ code: "FORBIDDEN", message: "This action was not approved." });
  }
}

/** The workspace's server a program calls `name`, with its credentials; refused before any contact. */
async function requireServer(
  db: Database,
  secrets: SecretStore,
  workspaceId: string,
  name: string,
): Promise<ResolvedMcpServer> {
  const names = await dashboardServerNames(db, workspaceId);
  const id = [...names].find(([, server]) => server === name)?.[0];
  const [row] = id ? await db.select().from(mcpServers).where(eq(mcpServers.id, id)) : [];
  const server = row && (await resolveMcpServer(db, secrets, workspaceId, row));
  if (!server) {
    throw new TRPCError({ code: "NOT_FOUND", message: `No MCP server "${name}" is available.` });
  }
  return server;
}

/**
 * Connects, checks the tool and runs it. Only the tool's own error text reaches the viewer:
 * transport errors can carry the server's URL, which members may not see.
 */
async function callTool(
  server: ResolvedMcpServer,
  call: ToolCall,
  readOnly: boolean,
): Promise<unknown> {
  const signal = AbortSignal.timeout(CALL_TIMEOUT_MS);
  const client = await createMCPClient({
    transport: { type: "http", url: server.url, headers: server.headers },
    initializationOptions: { signal },
  }).catch(() => {
    throw new TRPCError({ code: "BAD_GATEWAY", message: "The MCP server could not be reached." });
  });
  try {
    const tools = await dashboardServerTools(client, call.server, await client.tools());
    const tool = tools.find((entry) => entry.name === `${call.server}.${call.tool}`);
    if (!tool) {
      throw new TRPCError({ code: "NOT_FOUND", message: `No tool "${call.tool}" is available.` });
    }
    if (readOnly && !tool.readOnly) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: `"${call.tool}" is not marked read-only, so a query cannot use it.`,
      });
    }
    return toolData(await tool.call(call.args, signal));
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    let message = "The tool call failed.";
    if (error instanceof McpToolError) message = error.toolErrorText.slice(0, 2000);
    else if (signal.aborted) message = "The tool took too long.";
    throw new TRPCError({ code: "BAD_GATEWAY", message });
  } finally {
    await client.close().catch(() => undefined);
  }
}

/** {@link dashboardProcedure} while the dashboard is on, for its managers too. */
const liveDashboardProcedure = dashboardProcedure.use(({ ctx, next }) => {
  if (!ctx.dashboard.enabled) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "This dashboard is turned off." });
  }
  return next();
});

export const dashboardRunProcedures = {
  /**
   * The viewer approved one mutation, seeing its tool and arguments. The token runs exactly that
   * call, once, for that viewer and dashboard, within {@link APPROVAL_TTL_MS}.
   */
  approve: liveDashboardProcedure
    .input(z.object({ call: dashboardApproveSchema }))
    .output(z.object({ approval: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const approval = newId();
      const hash = await approvalHash(ctx.identity.id, ctx.dashboard.id, input.call);
      await ctx.kv.command("SET", [approvalKey(approval), hash, "PX", String(APPROVAL_TTL_MS)]);
      return { approval };
    }),

  /** Runs one query or approved mutation as the viewer and returns what the program reads. */
  run: liveDashboardProcedure
    .input(z.object({ call: dashboardRunSchema }))
    .output(z.object({ data: z.unknown() }))
    .mutation(async ({ ctx, input }) => {
      const { call } = input;
      const viewer = ctx.identity.id;
      const limit = await takeRateLimit(ctx.kv, "dashboardRun", viewer);
      if (!limit.ok) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: `Too many dashboard requests. Try again in ${Math.ceil(limit.retryAfterMs / 1000)} seconds.`,
        });
      }
      const server = await requireServer(ctx.db, ctx.secrets, ctx.workspace.id, call.server);
      if (call.kind === "mutation") {
        await spendApproval(
          ctx.kv,
          call.approval,
          await approvalHash(viewer, ctx.dashboard.id, call),
        );
      }
      const data = await withSlot(ctx.kv, viewer, () =>
        callTool(server, call, call.kind === "query"),
      );
      return { data };
    }),
};
