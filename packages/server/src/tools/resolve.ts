import { WEB_SEARCH_TOOL_ID } from "contracts/chatroom/tools";
import { asc, and, eq, inArray } from "drizzle-orm";

import type { ChatRow } from "platform/db/schema/chats";
import { mcpServers } from "platform/db/schema/tools";
import type { Database } from "platform/ports/types";
import {
  EXA_SECRET_NAME,
  MCP_SECRET_NAME,
  workspaceExaSecretNamespace,
  workspaceMcpSecretNamespace,
} from "platform/secrets/namespaces";
import type { SecretStore } from "platform/secrets/store";
import { loadEffectiveSelection } from "./selection";

/** An MCP server of a chat turn, with its credentials resolved. Never leaves the server. */
export type ResolvedMcpServer = {
  id: string;
  name: string;
  url: string;
  /** Tools stay inside Code Mode (`true`) or are exposed as direct tool calls (`false`). */
  codeMode: boolean;
  /** Present for `bearer` servers: `Authorization: Bearer <token>`. */
  headers?: Record<string, string>;
};

export type ResolvedChatTools = {
  /** Enabled built-in tool set ids, in registry order. */
  builtinToolSets: string[];
  mcpServers: ResolvedMcpServer[];
  /** Set only when Web Search is enabled and the workspace has an Exa key. */
  exaApiKey: string | null;
};

/**
 * Resolves what a chat turn runs with: the chat's override, else the workspace defaults, restricted
 * to servers that still exist. The only place bearer tokens and the Exa key are decrypted; callers
 * keep them out of procedure outputs, logs and prompts.
 *
 * A server whose token is missing is omitted (it cannot authenticate); an unreadable one (its
 * Secret Store key version is not configured) fails the turn so the operator notices.
 */
export async function resolveChatTools(
  db: Database,
  secrets: SecretStore,
  chat: Pick<ChatRow, "id" | "builtinToolSets" | "disabledBuiltinToolSets">,
  workspace: { id: string },
): Promise<ResolvedChatTools> {
  const { selection } = await loadEffectiveSelection(db, chat, workspace.id);

  const rows =
    selection.mcpServers.length === 0
      ? []
      : await db
          .select()
          .from(mcpServers)
          .where(
            and(
              eq(mcpServers.workspaceId, workspace.id),
              inArray(mcpServers.id, selection.mcpServers),
            ),
          )
          .orderBy(asc(mcpServers.createdAt), asc(mcpServers.id));

  const resolved: ResolvedMcpServer[] = [];
  for (const server of rows) {
    const base = { id: server.id, name: server.name, url: server.url, codeMode: server.codeMode };
    if (server.authType !== "bearer") {
      resolved.push(base);
      continue;
    }

    const token = await secrets.get(db, {
      namespace: workspaceMcpSecretNamespace(workspace.id, server.id),
      name: MCP_SECRET_NAME,
    });
    if (token.ok) {
      resolved.push({ ...base, headers: { Authorization: `Bearer ${token.value}` } });
    } else if (token.reason === "key_unavailable") {
      throw new Error(`Secret Store recovery required for MCP server ${server.id}.`);
    }
  }

  let exaApiKey: string | null = null;
  if (selection.builtinToolSets.includes(WEB_SEARCH_TOOL_ID)) {
    const exa = await secrets.get(db, {
      namespace: workspaceExaSecretNamespace(workspace.id),
      name: EXA_SECRET_NAME,
    });
    if (exa.ok) exaApiKey = exa.value;
    else if (exa.reason === "key_unavailable") {
      throw new Error("Secret Store recovery required for the workspace Exa credential.");
    }
  }

  return { builtinToolSets: selection.builtinToolSets, mcpServers: resolved, exaApiKey };
}
