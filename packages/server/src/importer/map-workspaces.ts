import type { SystemPromptSettings } from "contracts/chatroom/system-prompt";
import type { LimitSettings } from "contracts/limits/settings";
import type { RoutingSettings } from "contracts/routing/settings";
import type { TelemetrySettings } from "contracts/telemetry/settings";
import type { StoredNotificationPreferences } from "contracts/notifications/contract";
import type { ChatWorkerTool } from "contracts/worker/chat-tools";

import { toBuffer } from "platform/db/bytes";
import {
  asRecord,
  creationDate,
  msDate,
  optArray,
  optBool,
  optNumber,
  optObject,
  optString,
  optStringArray,
  reqString,
  reqStringArray,
  rowWhere,
  tableRows,
} from "./convex-export";
import { addIssue, mapRow, noteRepair, type ImportContext } from "./plan";

/**
 * Workspaces, members, settings, projects and preferences. Names: the plaintext `name`/`icon`
 * columns are dropped by the new schema, so a row must be either the post-cutover default
 * (placeholder name, no icon, no box) or carry a `legacyContent` box sealed to the workspace
 * member key, which transplants verbatim into the sealed-name columns. Anything else is refused
 * (T11.2). Project Worker folders reference Convex-era Workers that are not imported; they are
 * dropped and counted for re-creation after re-enrollment.
 */

type SealedName = { nameBox: Buffer; nameKeyId: string; nameEpoch: number };
type NoName = { nameBox: null; nameKeyId: null; nameEpoch: null };

function sealedName(
  ctx: ImportContext,
  table: "workspaces" | "projects",
  row: Record<string, unknown>,
  where: string,
): SealedName | NoName | undefined {
  const placeholder = table === "workspaces" ? "Workspace" : "Project";
  const name = reqString(row, where, "name");
  const icon = optString(row, where, "icon");
  const legacy = row.legacyContent;
  if (legacy === undefined) {
    if (name !== placeholder || icon !== undefined) {
      addIssue(
        ctx,
        where,
        `plaintext ${table === "workspaces" ? "workspace" : "project"} name without a sealed box cannot be imported`,
      );
      return undefined;
    }
    return { nameBox: null, nameKeyId: null, nameEpoch: null };
  }
  const box = asRecord(where, "legacyContent", legacy);
  if (box.kind !== "workspace_member") {
    addIssue(ctx, where, `sealed name has kind ${String(box.kind)}, expected workspace_member`);
    return undefined;
  }
  if (box.storageId !== undefined) {
    addIssue(ctx, where, "sealed name envelope lives in file storage, which names never do");
    return undefined;
  }
  if (name !== placeholder || icon !== undefined) {
    addIssue(ctx, where, "plaintext name beside a sealed name box");
    return undefined;
  }
  if (
    typeof box.keyId !== "string" ||
    typeof box.epoch !== "number" ||
    !Number.isInteger(box.epoch)
  ) {
    addIssue(ctx, where, "sealed name box has no keyId/epoch");
    return undefined;
  }
  if (!(box.box instanceof Uint8Array)) {
    addIssue(ctx, where, "sealed name box has no bytes");
    return undefined;
  }
  return { nameBox: toBuffer(box.box), nameKeyId: box.keyId, nameEpoch: box.epoch };
}

export function mapWorkspaces(ctx: ImportContext): void {
  for (const row of tableRows(ctx.data, "workspaces")) {
    const where = rowWhere("workspaces", row);
    mapRow(ctx, where, () => {
      const ownerId = reqString(row, where, "ownerId");
      if (!ctx.userIds.has(ownerId)) {
        addIssue(ctx, where, `owner ${ownerId} is not in the export`);
        return;
      }
      const name = sealedName(ctx, "workspaces", row, where);
      if (!name) return;
      const keyEpoch = optNumber(row, where, "keyEpoch");
      ctx.plan.workspaces.push({
        id: row._id,
        ownerId,
        ...name,
        color: optString(row, where, "color") ?? null,
        archivedAt: (() => {
          const archivedAt = optNumber(row, where, "archivedAt");
          return archivedAt === undefined ? null : msDate(archivedAt);
        })(),
        keyEpoch: keyEpoch ?? null,
        createdAt: creationDate(row),
      });
    });
  }

  const memberKeys = new Set<string>();
  for (const row of tableRows(ctx.data, "workspace_members")) {
    const where = rowWhere("workspace_members", row);
    mapRow(ctx, where, () => {
      const workspaceId = reqString(row, where, "workspace");
      if (!ctx.workspaceOwners.has(workspaceId)) {
        addIssue(ctx, where, `workspace ${workspaceId} is not in the export`);
        return;
      }
      const userId = reqString(row, where, "userId");
      if (!ctx.userIds.has(userId)) {
        noteRepair(ctx, "workspace members dropped (user missing)");
        return;
      }
      const key = `${workspaceId}\0${userId}`;
      if (memberKeys.has(key)) {
        addIssue(ctx, where, "duplicate workspace member");
        return;
      }
      memberKeys.add(key);
      ctx.plan.workspaceMembers.push({
        id: row._id,
        workspaceId,
        userId,
        createdAt: creationDate(row),
      });
    });
  }
}

export function mapWorkspaceSettings(ctx: ImportContext): void {
  const seen = new Set<string>();
  for (const row of tableRows(ctx.data, "workspace_settings")) {
    const where = rowWhere("workspace_settings", row);
    mapRow(ctx, where, () => {
      const workspaceId = reqString(row, where, "workspace");
      if (!ctx.workspaceOwners.has(workspaceId)) {
        addIssue(ctx, where, `workspace ${workspaceId} is not in the export`);
        return;
      }
      if (seen.has(workspaceId)) {
        addIssue(ctx, where, `duplicate settings for workspace ${workspaceId}`);
        return;
      }
      seen.add(workspaceId);
      const cot = optBool(row, where, "enableChainOfThought", true);
      ctx.plan.workspaceSettings.push({
        workspaceId,
        defaultModel: optString(row, where, "defaultModel") ?? null,
        titleModel: optString(row, where, "titleModel") ?? null,
        // `null` means on; Convex's absent and the server's `true` both map to the column default.
        enableChainOfThought: cot ? null : false,
        telemetry: (optObject(row, where, "telemetry") ?? null) as TelemetrySettings | null,
        builtinToolSets: reqStringArray(row, where, "builtinToolSets"),
        disabledBuiltinToolSets: optStringArray(row, where, "disabledBuiltinToolSets") ?? [],
        routing: (optObject(row, where, "routing") ?? null) as RoutingSettings | null,
        limits: (optObject(row, where, "limits") ?? null) as LimitSettings | null,
        systemPrompt: (optObject(row, where, "systemPrompt") ??
          null) as SystemPromptSettings | null,
        // Worker tool *names* are settings, not Worker identities: they carry over.
        workerTools: (optArray(row, where, "workerTools") ?? []) as ChatWorkerTool[],
        createdAt: creationDate(row),
      });

      // Default MCP servers become join rows; ids that no longer resolve are dropped and counted.
      for (const serverId of reqStringArray(row, where, "mcpServers")) {
        if (ctx.mcpWorkspaces.get(serverId) !== workspaceId) {
          noteRepair(ctx, "default MCP servers dropped (missing or foreign)");
          continue;
        }
        ctx.plan.workspaceDefaultMcpServers.push({ workspaceId, mcpServerId: serverId });
      }
    });
  }
}

export function mapProjects(ctx: ImportContext): void {
  for (const row of tableRows(ctx.data, "projects")) {
    const where = rowWhere("projects", row);
    mapRow(ctx, where, () => {
      const workspaceId = reqString(row, where, "workspace");
      if (!ctx.workspaceOwners.has(workspaceId)) {
        addIssue(ctx, where, `workspace ${workspaceId} is not in the export`);
        return;
      }
      const name = sealedName(ctx, "projects", row, where);
      if (!name) return;
      const creator = reqString(row, where, "userId");
      if (!ctx.userIds.has(creator)) {
        noteRepair(ctx, "project creators nulled (user missing)");
      }
      if (row.folders !== undefined) {
        const folders = row.folders;
        if (Array.isArray(folders)) {
          for (let i = 0; i < folders.length; i++)
            noteRepair(ctx, "project folders dropped (Worker re-enrollment)");
        }
      }
      if (row.defaultWorkerId !== undefined) {
        noteRepair(ctx, "project default Workers dropped (Worker re-enrollment)");
      }
      ctx.plan.projects.push({
        id: row._id,
        workspaceId,
        userId: ctx.userIds.has(creator) ? creator : null,
        ...name,
        color: optString(row, where, "color") ?? null,
        createdAt: creationDate(row),
      });
    });
  }
}

export function mapPreferences(ctx: ImportContext): void {
  const seen = new Set<string>();
  for (const row of tableRows(ctx.data, "user_preferences")) {
    const where = rowWhere("user_preferences", row);
    mapRow(ctx, where, () => {
      const userId = reqString(row, where, "userId");
      if (!ctx.userIds.has(userId)) {
        addIssue(ctx, where, `user ${userId} is not in the export`);
        return;
      }
      if (seen.has(userId)) {
        addIssue(ctx, where, `duplicate preferences for user ${userId}`);
        return;
      }
      seen.add(userId);
      ctx.plan.userPreferences.push({
        userId,
        pinnedModels: reqStringArray(row, where, "pinnedModels"),
        hiddenModels: reqStringArray(row, where, "hiddenModels"),
        notifications: (optObject(row, where, "notifications") ??
          null) as StoredNotificationPreferences | null,
      });
    });
  }
}
