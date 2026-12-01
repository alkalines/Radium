import { MCP_AUTH_TYPES, MCP_TRANSPORTS } from "contracts/chatroom/tools";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

import { user } from "./auth";
import { chats } from "./chats";
import { workspaces } from "./workspaces";

/*
 * Tool tables (`src/tools/`). Code Mode interactions are not a table: they live in Valkey with a
 * TTL (`src/tools/interactions.ts`).
 */

/**
 * An MCP server attached to a workspace. The bearer token (if any) lives in the Secret Store under
 * `workspaceMcpSecretNamespace(workspace, id)`; `preview` keeps only its masked display value.
 * The creator is kept for attribution and becomes `null` when their account is deleted.
 */
export const mcpServers = pgTable(
  "mcp_servers",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    url: text("url").notNull(),
    transport: text("transport", { enum: MCP_TRANSPORTS }).notNull().default("http"),
    authType: text("auth_type", { enum: MCP_AUTH_TYPES }).notNull(),
    /** Masked token preview (`{ token }`); `null` unless `auth_type` is `bearer`. */
    preview: jsonb("preview").$type<Record<string, string>>(),
    /** Tools stay inside Code Mode (`true`) or are exposed as direct tool calls. */
    codeMode: boolean("code_mode").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    index("mcp_servers_workspace_id_created_at_idx").on(table.workspaceId, table.createdAt),
    check("mcp_servers_transport_check", sql`${table.transport} in ('http')`),
    check("mcp_servers_auth_type_check", sql`${table.authType} in ('none', 'bearer')`),
  ],
);

/** MCP servers enabled by default for new chats of a workspace. Deleting a server drops its rows. */
export const workspaceDefaultMcpServers = pgTable(
  "workspace_default_mcp_servers",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    mcpServerId: text("mcp_server_id")
      .notNull()
      .references(() => mcpServers.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({
      name: "workspace_default_mcp_servers_pkey",
      columns: [table.workspaceId, table.mcpServerId],
    }),
    index("workspace_default_mcp_servers_mcp_server_id_idx").on(table.mcpServerId),
  ],
);

/**
 * MCP servers of a chat's tool override (`chats.builtin_tool_sets` not null). Rows exist only for
 * servers of the chat's workspace; deleting a server or the chat removes them.
 */
export const chatMcpServers = pgTable(
  "chat_mcp_servers",
  {
    chatId: text("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    mcpServerId: text("mcp_server_id")
      .notNull()
      .references(() => mcpServers.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ name: "chat_mcp_servers_pkey", columns: [table.chatId, table.mcpServerId] }),
    index("chat_mcp_servers_mcp_server_id_idx").on(table.mcpServerId),
  ],
);

export type McpServerRow = typeof mcpServers.$inferSelect;
