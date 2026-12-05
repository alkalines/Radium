import { TRPCError } from "@trpc/server";
import {
  EXA_API_KEY_PREVIEW_KEY,
  exaApiKeySchema,
  MCP_BEARER_SECRET_KEY,
  mcpServerCreateSchema,
  mcpServerUpdateSchema,
  mcpServerViewSchema,
} from "contracts/chatroom/tools";
import { credentialPreview } from "contracts/gateway/provider";
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";

import { newId } from "platform/db/id";
import { mcpServers } from "platform/db/schema/tools";
import { invalidate } from "platform/live/invalidations";
import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import {
  EXA_SECRET_NAME,
  MCP_SECRET_NAME,
  workspaceExaSecretNamespace,
  workspaceMcpSecretNamespace,
} from "platform/secrets/namespaces";
import { type WorkspaceContext, workspaceAudience } from "platform/workspaces/access";
import { ownedWorkspaceProcedure, workspaceProcedure } from "platform/workspaces/procedures";
import { settingsKey } from "platform/workspaces/settings";
import { ALL_CHAT_TOOLS_KEY, defaultsKey, exaKeyKey, mcpServersKey } from "./keys";

/**
 * After a server change everyone sees: the server lists, and for a deletion also the defaults
 * (`tools.defaults`, `workspaces.settings`) and every chat's tools, which lose the server by cascade.
 */
async function announceServerChange(
  deps: { kv: Kv; db: Database },
  workspace: WorkspaceContext,
  deleted: boolean,
) {
  await invalidate(deps.kv, await workspaceAudience(deps.db, workspace), [
    mcpServersKey(workspace.id),
    ...(deleted ? [defaultsKey(workspace.id), settingsKey(workspace.id), ALL_CHAT_TOOLS_KEY] : []),
  ]);
}

const serverIdInput = z.object({ server: z.string().min(1).max(64) });

export const mcpServerProcedures = {
  /**
   * The workspace's MCP servers, oldest first. Members see names and flags only; the owner also
   * sees URLs and masked token previews. Secrets are never returned.
   */
  mcpServers: workspaceProcedure.output(z.array(mcpServerViewSchema)).query(async ({ ctx }) => {
    const owner = ctx.workspace.role === "owner";
    const rows = await ctx.db
      .select()
      .from(mcpServers)
      .where(eq(mcpServers.workspaceId, ctx.workspace.id))
      .orderBy(asc(mcpServers.createdAt), asc(mcpServers.id));

    return rows.map((server) => ({
      id: server.id,
      name: server.name,
      transport: server.transport,
      auth: server.authType,
      codeMode: server.codeMode,
      url: owner ? server.url : null,
      preview: owner ? server.preview : null,
      createdAt: server.createdAt.getTime(),
    }));
  }),

  /** Attaches an MCP server; a bearer token goes to Secret Store. Owner only. */
  createMcpServer: ownedWorkspaceProcedure
    .input(mcpServerCreateSchema)
    .output(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      if (input.auth === "bearer" && input.secret === undefined) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "A bearer token is required for bearer authentication.",
        });
      }

      const id = newId();
      const preview =
        input.auth === "bearer" && input.secret !== undefined
          ? { [MCP_BEARER_SECRET_KEY]: credentialPreview(input.secret) }
          : null;

      await ctx.db.transaction(async (tx) => {
        await tx.insert(mcpServers).values({
          id,
          workspaceId: ctx.workspace.id,
          userId: ctx.identity.id,
          name: input.name,
          url: input.url,
          authType: input.auth,
          preview,
          codeMode: input.codeMode,
        });
        if (preview && input.secret !== undefined) {
          await ctx.secrets.put(tx, {
            namespace: workspaceMcpSecretNamespace(ctx.workspace.id, id),
            name: MCP_SECRET_NAME,
            value: input.secret,
            metadata: { kind: "mcp", mcpServer: id, preview },
          });
        }
      });

      await announceServerChange(ctx, ctx.workspace, false);
      return { id };
    }),

  /**
   * Edits an MCP server; omitted fields are kept. A given `secret` replaces the token, switching
   * away from `bearer` deletes it. Owner only.
   */
  updateMcpServer: ownedWorkspaceProcedure
    .input(mcpServerUpdateSchema)
    .mutation(async ({ ctx, input }) => {
      await ctx.db.transaction(async (tx) => {
        const [server] = await tx
          .select()
          .from(mcpServers)
          .where(and(eq(mcpServers.id, input.server), eq(mcpServers.workspaceId, ctx.workspace.id)))
          .for("no key update");
        if (!server) throw new TRPCError({ code: "NOT_FOUND", message: "MCP server not found." });

        const auth = input.auth ?? server.authType;
        const secretRef = {
          namespace: workspaceMcpSecretNamespace(ctx.workspace.id, server.id),
          name: MCP_SECRET_NAME,
        };
        let preview = server.preview;

        if (auth !== "bearer") {
          preview = null;
          await ctx.secrets.remove(tx, secretRef);
        } else if (input.secret !== undefined) {
          preview = { [MCP_BEARER_SECRET_KEY]: credentialPreview(input.secret) };
          await ctx.secrets.put(tx, {
            ...secretRef,
            value: input.secret,
            metadata: { kind: "mcp", mcpServer: server.id, preview },
          });
        } else if (server.authType !== "bearer") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "A bearer token is required for bearer authentication.",
          });
        }

        await tx
          .update(mcpServers)
          .set({
            name: input.name,
            url: input.url,
            codeMode: input.codeMode,
            authType: auth,
            preview,
          })
          .where(eq(mcpServers.id, server.id));
      });

      await announceServerChange(ctx, ctx.workspace, false);
    }),

  /**
   * Deletes an MCP server and its token. Workspace defaults and chat overrides lose it by cascade.
   * Deleting a missing server is a no-op. Owner only.
   */
  deleteMcpServer: ownedWorkspaceProcedure.input(serverIdInput).mutation(async ({ ctx, input }) => {
    const deleted = await ctx.db.transaction(async (tx) => {
      const removed = await tx
        .delete(mcpServers)
        .where(and(eq(mcpServers.id, input.server), eq(mcpServers.workspaceId, ctx.workspace.id)))
        .returning({ id: mcpServers.id });
      if (removed.length === 0) return false;

      await ctx.secrets.remove(tx, {
        namespace: workspaceMcpSecretNamespace(ctx.workspace.id, input.server),
        name: MCP_SECRET_NAME,
      });
      return true;
    });

    if (deleted) await announceServerChange(ctx, ctx.workspace, true);
  }),

  /** Masked preview of the workspace's Exa API key (web search), or `null` if none. Owner only. */
  exaKey: ownedWorkspaceProcedure
    .output(z.object({ preview: z.string() }).nullable())
    .query(async ({ ctx }) => {
      const secret = await ctx.secrets.get(ctx.db, {
        namespace: workspaceExaSecretNamespace(ctx.workspace.id),
        name: EXA_SECRET_NAME,
      });
      if (!secret.ok) {
        if (secret.reason === "not_found") return null;
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Secret Store recovery required for the workspace Exa credential.",
        });
      }

      const preview = secret.metadata?.preview?.[EXA_API_KEY_PREVIEW_KEY];
      return preview ? { preview } : null;
    }),

  /** Creates or replaces the workspace's Exa API key. Write-only. Owner only. */
  setExaKey: ownedWorkspaceProcedure
    .input(z.object({ apiKey: exaApiKeySchema }))
    .mutation(async ({ ctx, input }) => {
      await ctx.secrets.put(ctx.db, {
        namespace: workspaceExaSecretNamespace(ctx.workspace.id),
        name: EXA_SECRET_NAME,
        value: input.apiKey,
        metadata: {
          kind: "exa",
          workspace: ctx.workspace.id,
          preview: { [EXA_API_KEY_PREVIEW_KEY]: credentialPreview(input.apiKey) },
        },
      });
      await invalidate(ctx.kv, [ctx.workspace.ownerId], [exaKeyKey(ctx.workspace.id)]);
    }),

  /** Deletes the workspace's Exa API key. Owner only. */
  deleteExaKey: ownedWorkspaceProcedure.mutation(async ({ ctx }) => {
    await ctx.secrets.remove(ctx.db, {
      namespace: workspaceExaSecretNamespace(ctx.workspace.id),
      name: EXA_SECRET_NAME,
    });
    await invalidate(ctx.kv, [ctx.workspace.ownerId], [exaKeyKey(ctx.workspace.id)]);
  }),
};
