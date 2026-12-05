import { TRPCError } from "@trpc/server";
import { z } from "zod";

import { sessionProcedure } from "../trpc/procedures";
import { loadWorkspaceAccess, type WorkspaceContext } from "./access";

/** Workspace ids are Convex `_id`s (imported) or UUIDv7 strings; both fit well under the cap. */
export const workspaceInput = z.object({ workspace: z.string().min(1).max(64) });

/**
 * A signed-in owner or explicit member of an active workspace. Adds `ctx.workspace` (row, caller
 * `role`, effective settings) from one joined read per call; procedures extend the input with
 * `.input(...)` and keep the `workspace` field.
 *
 * Fails with `UNAUTHORIZED` without a session and `NOT_FOUND` for a missing, archived or foreign
 * workspace alike, so callers cannot probe which workspaces exist. Chat visibility (personal
 * chats are private even from owners) is not decided here; chat procedures check it.
 */
export const workspaceProcedure = sessionProcedure
  .input(workspaceInput)
  .use(async ({ ctx, input, next }) => {
    const workspace = await loadWorkspaceAccess(ctx.db, {
      workspace: input.workspace,
      userId: ctx.identity.id,
    });

    if (!workspace) throw new TRPCError({ code: "NOT_FOUND", message: "Workspace not found." });

    return next({ ctx: { workspace } });
  });

/**
 * {@link workspaceProcedure} restricted to the owner: configuration, credentials, keys, MCP
 * servers, defaults and telemetry. Members get `FORBIDDEN` (they already know the workspace
 * exists, so there is nothing to hide); everyone else keeps the `NOT_FOUND` above.
 */
export const ownedWorkspaceProcedure = workspaceProcedure.use(({ ctx, next }) => {
  const { workspace } = ctx;

  if (workspace.role !== "owner") {
    throw new TRPCError({ code: "FORBIDDEN", message: "Only the workspace owner can do this." });
  }

  return next({ ctx: { workspace: workspace as WorkspaceContext & { role: "owner" } } });
});
