import {
  enabledBuiltinToolSets,
  storedBuiltinToolSets,
  type ToolSelection,
} from "contracts/chatroom/tools";
import { and, asc, eq, inArray } from "drizzle-orm";

import { chats, type ChatRow } from "platform/db/schema/chats";
import { chatMcpServers, mcpServers, workspaceDefaultMcpServers } from "platform/db/schema/tools";
import { workspaceSettings } from "platform/db/schema/workspaces";
import type { Database } from "platform/ports/types";

/**
 * Tool selections: which built-in sets and MCP servers are active for a workspace's defaults and for
 * a chat's override. Clients send complete selections (every enabled set, default-on included);
 * storage keeps opt-ins and opt-outs (`storedBuiltinToolSets`), so default-on sets added later are
 * on for older rows. MCP servers are rows of a join table, so a deleted server disappears from every
 * selection by cascade.
 */

/**
 * Drops unknown built-in ids and MCP servers outside `workspaceId` (or already deleted) from a
 * client selection, keeping the client's order and removing duplicates. `tx` must be a
 * transaction: the surviving servers are locked `FOR KEY SHARE` until it ends, so a concurrent
 * delete cannot slip between this check and the join-table insert.
 */
export async function sanitizeSelection(
  tx: Database,
  workspaceId: string,
  selection: ToolSelection,
): Promise<ToolSelection> {
  const requested = [...new Set(selection.mcpServers)];
  const owned =
    requested.length === 0
      ? []
      : await tx
          .select({ id: mcpServers.id })
          .from(mcpServers)
          .where(and(eq(mcpServers.workspaceId, workspaceId), inArray(mcpServers.id, requested)))
          .for("key share");
  const ownedIds = new Set(owned.map((server) => server.id));

  return {
    builtinToolSets: enabledBuiltinToolSets(storedBuiltinToolSets(selection.builtinToolSets)),
    mcpServers: requested.filter((id) => ownedIds.has(id)),
  };
}

/** The workspace's effective default selection. */
export async function loadDefaultSelection(
  db: Database,
  workspaceId: string,
): Promise<ToolSelection> {
  const [[row], servers] = await Promise.all([
    db
      .select({
        builtinToolSets: workspaceSettings.builtinToolSets,
        disabledBuiltinToolSets: workspaceSettings.disabledBuiltinToolSets,
      })
      .from(workspaceSettings)
      .where(eq(workspaceSettings.workspaceId, workspaceId)),
    db
      .select({ id: workspaceDefaultMcpServers.mcpServerId })
      .from(workspaceDefaultMcpServers)
      .where(eq(workspaceDefaultMcpServers.workspaceId, workspaceId))
      .orderBy(asc(workspaceDefaultMcpServers.mcpServerId)),
  ]);

  return {
    builtinToolSets: enabledBuiltinToolSets(row ?? { builtinToolSets: [] }),
    mcpServers: servers.map((server) => server.id),
  };
}

/** The chat's override as a selection, or `null` when it inherits the workspace defaults. */
export async function loadChatOverride(
  db: Database,
  chat: Pick<ChatRow, "id" | "builtinToolSets" | "disabledBuiltinToolSets">,
): Promise<ToolSelection | null> {
  if (chat.builtinToolSets === null) return null;

  const servers = await db
    .select({ id: chatMcpServers.mcpServerId })
    .from(chatMcpServers)
    .where(eq(chatMcpServers.chatId, chat.id))
    .orderBy(asc(chatMcpServers.mcpServerId));

  return {
    builtinToolSets: enabledBuiltinToolSets({
      builtinToolSets: chat.builtinToolSets,
      disabledBuiltinToolSets: chat.disabledBuiltinToolSets ?? [],
    }),
    mcpServers: servers.map((server) => server.id),
  };
}

/** The selection a chat runs with: its override, else the workspace defaults. */
export async function loadEffectiveSelection(
  db: Database,
  chat: Pick<ChatRow, "id" | "builtinToolSets" | "disabledBuiltinToolSets">,
  workspaceId: string,
): Promise<{ selection: ToolSelection; source: "chat" | "defaults" }> {
  const override = await loadChatOverride(db, chat);
  if (override) return { selection: override, source: "chat" };
  return { selection: await loadDefaultSelection(db, workspaceId), source: "defaults" };
}

/**
 * Replaces the workspace default MCP servers with `serverIds`, already sanitized inside `tx`.
 * Serialized per workspace by the settings row lock the caller took by writing the settings first.
 */
export async function replaceDefaultMcpServers(
  tx: Database,
  workspaceId: string,
  serverIds: string[],
): Promise<void> {
  await tx
    .delete(workspaceDefaultMcpServers)
    .where(eq(workspaceDefaultMcpServers.workspaceId, workspaceId));
  if (serverIds.length === 0) return;
  await tx
    .insert(workspaceDefaultMcpServers)
    .values(serverIds.map((mcpServerId) => ({ workspaceId, mcpServerId })));
}

/**
 * Sets (or with `null` clears) a chat's override. The chat row update comes first: it locks the row,
 * so concurrent writers of the same chat serialize before touching the join table.
 */
export async function writeChatOverride(
  tx: Database,
  chat: Pick<ChatRow, "id" | "workspaceId">,
  selection: ToolSelection | null,
): Promise<void> {
  await tx
    .update(chats)
    .set(
      selection
        ? storedBuiltinToolSets(selection.builtinToolSets)
        : { builtinToolSets: null, disabledBuiltinToolSets: null },
    )
    .where(eq(chats.id, chat.id));
  await tx.delete(chatMcpServers).where(eq(chatMcpServers.chatId, chat.id));
  if (!selection) return;

  const { mcpServers: serverIds } = await sanitizeSelection(tx, chat.workspaceId, selection);
  if (serverIds.length === 0) return;
  await tx
    .insert(chatMcpServers)
    .values(serverIds.map((mcpServerId) => ({ chatId: chat.id, mcpServerId })));
}
