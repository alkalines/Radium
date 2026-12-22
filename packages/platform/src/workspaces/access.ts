import { DEFAULT_RESPONSE_FORMAT } from "contracts/chatroom/response-format";
import { DEFAULT_SYSTEM_PROMPT_SETTINGS } from "contracts/chatroom/system-prompt";
import { DEFAULT_LIMIT_SETTINGS } from "contracts/limits/settings";
import { DEFAULT_ROUTING_SETTINGS } from "contracts/routing/settings";
import { DEFAULT_TELEMETRY_SETTINGS } from "contracts/telemetry/settings";
import type { WorkspaceSettings } from "contracts/workspaces/settings";
import type { WorkspaceRole } from "contracts/workspaces/workspace";
import { and, eq, exists, isNull, or, sql } from "drizzle-orm";

import { workspaceDefaultMcpServers } from "../db/schema/tools";
import { workspaceMembers, workspaces, workspaceSettings } from "../db/schema/workspaces";
import type { Database } from "../ports/types";

/**
 * An active workspace the caller may use, with its effective settings, as loaded once per request.
 * A request-scoped snapshot: never cache it across requests (membership and archive state change).
 */
export type WorkspaceContext = {
  id: string;
  ownerId: string;
  color: string | null;
  keyEpoch: number | null;
  createdAt: Date;
  role: WorkspaceRole;
  settings: WorkspaceSettings;
};

type WorkspaceSettingsRow = typeof workspaceSettings.$inferSelect;

/**
 * Resolve a stored settings row (or its absence) to effective settings. The one place where
 * "unset" becomes a default; there is no fallback to pre-workspace user settings.
 */
export function effectiveWorkspaceSettings(
  row: WorkspaceSettingsRow | null,
  mcpServers: string[],
): WorkspaceSettings {
  return {
    defaultModel: row?.defaultModel ?? null,
    titleModel: row?.titleModel ?? null,
    titleDecisionsModel: row?.titleDecisionsModel ?? null,
    openUiRepairModel: row?.openUiRepairModel ?? null,
    enableChainOfThought: row?.enableChainOfThought ?? true,
    telemetry: row?.telemetry ?? DEFAULT_TELEMETRY_SETTINGS,
    builtinToolSets: row?.builtinToolSets ?? [],
    disabledBuiltinToolSets: row?.disabledBuiltinToolSets ?? [],
    mcpServers,
    workerTools: row?.workerTools ?? [],
    routing: row?.routing ?? DEFAULT_ROUTING_SETTINGS,
    limits: row?.limits ?? DEFAULT_LIMIT_SETTINGS,
    systemPrompt: row?.systemPrompt ?? DEFAULT_SYSTEM_PROMPT_SETTINGS,
    responseFormat: row?.responseFormat ?? DEFAULT_RESPONSE_FORMAT,
    openUiHtmlView: row?.openUiHtmlView ?? false,
  };
}

/**
 * Load a workspace the user owns or is an explicit member of, with its effective settings, in
 * one SQL statement (workspace ⟕ settings, membership as an `EXISTS` on the unique
 * `(workspace_id, user_id)` index).
 *
 * Returns `null` when the workspace does not exist, is archived (for the owner too, as in
 * Convex `canAccessWorkspace`), or the user has no access. Callers must report all three the same
 * way (`NOT_FOUND`) so existence is not leaked. `userId` must be server-derived (session, Worker
 * identity), never client input.
 */
export async function loadWorkspaceAccess(
  db: Database,
  input: { workspace: string; userId: string },
): Promise<WorkspaceContext | null> {
  const membership = db
    .select({ one: sql`1` })
    .from(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaces.id),
        eq(workspaceMembers.userId, input.userId),
      ),
    );

  const defaultServers = db
    .select({
      ids: sql<
        string[]
      >`coalesce(array_agg(${workspaceDefaultMcpServers.mcpServerId} order by ${workspaceDefaultMcpServers.mcpServerId}), '{}')`,
    })
    .from(workspaceDefaultMcpServers)
    .where(eq(workspaceDefaultMcpServers.workspaceId, workspaces.id));

  const [found] = await db
    .select({
      id: workspaces.id,
      ownerId: workspaces.ownerId,
      color: workspaces.color,
      keyEpoch: workspaces.keyEpoch,
      createdAt: workspaces.createdAt,
      settings: workspaceSettings,
      mcpServers: sql<string[]>`(${defaultServers})`,
    })
    .from(workspaces)
    .leftJoin(workspaceSettings, eq(workspaceSettings.workspaceId, workspaces.id))
    .where(
      and(
        eq(workspaces.id, input.workspace),
        isNull(workspaces.archivedAt),
        or(eq(workspaces.ownerId, input.userId), exists(membership)),
      ),
    )
    .limit(1);

  if (!found) return null;

  const { settings, mcpServers, ...workspace } = found;

  return {
    ...workspace,
    role: workspace.ownerId === input.userId ? "owner" : "member",
    settings: effectiveWorkspaceSettings(settings, mcpServers),
  };
}

/**
 * Everyone who can access the workspace (owner and explicit members), for invalidations after a
 * change all of them see.
 */
export async function workspaceAudience(
  db: Database,
  workspace: { id: string; ownerId: string },
): Promise<string[]> {
  const members = await db
    .select({ userId: workspaceMembers.userId })
    .from(workspaceMembers)
    .where(eq(workspaceMembers.workspaceId, workspace.id));
  return [workspace.ownerId, ...members.map((member) => member.userId)];
}
