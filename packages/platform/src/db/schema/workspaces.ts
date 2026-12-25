import { RESPONSE_FORMATS } from "contracts/chatroom/response-format";
import type { SystemPromptSettings } from "contracts/chatroom/system-prompt";
import type { LimitSettings } from "contracts/limits/settings";
import type { RoutingSettings } from "contracts/routing/settings";
import type { TelemetrySettings } from "contracts/telemetry/settings";
import type { ChatWorkerTool } from "contracts/worker/chat-tools";
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  boolean,
  bytea,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { user } from "./auth";

/*
 * Workspace tables. Timestamps are `timestamptz` (`mode: "date"`); procedure outputs convert them
 * to epoch ms. Imported rows keep their Convex `_id` (invariant 1); `_creationTime` → `created_at`.
 */

/**
 * A name and icon sealed to the workspace member key (`contracts/workspaces/names`): the box
 * bytes, the key id and epoch it was sealed to. All three are set or all are `null` (default name
 * and icon). There is no plaintext name column: Convex stopped writing plaintext names at the
 * E2EE cutover, and the importer only takes post-cutover data. Fresh builders per call, so
 * several tables can use them.
 */
export function sealedNameColumns() {
  return {
    nameBox: bytea("name_box"),
    nameKeyId: text("name_key_id"),
    nameEpoch: integer("name_epoch"),
  };
}

/** CHECK keeping {@link sealedNameColumns} all set or all `null`. */
export function sealedNameCheck(
  name: string,
  table: { nameBox: AnyPgColumn; nameKeyId: AnyPgColumn; nameEpoch: AnyPgColumn },
) {
  return check(
    name,
    sql`(${table.nameBox} is null) = (${table.nameKeyId} is null) and (${table.nameBox} is null) = (${table.nameEpoch} is null)`,
  );
}

/**
 * The ownership and credential boundary for Gateway, Chatroom and Worker resources. Owners are
 * Better Auth users (Convex `ownerType: "user"` was the only owner kind and is not a column);
 * deleting the owner account deletes the workspace and everything hanging off it.
 */
export const workspaces = pgTable(
  "workspaces",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    ...sealedNameColumns(),
    /** Tile color name; unknown names resolve to the default on the client. */
    color: text("color"),
    /** Set while archived; an archived workspace is invisible to every procedure, owner included. */
    archivedAt: timestamp("archived_at", { withTimezone: true, mode: "date" }),
    /** Current workspace key epoch (E2EE); `null` until the owner creates keys. */
    keyEpoch: integer("key_epoch"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    index("workspaces_owner_id_idx").on(table.ownerId),
    sealedNameCheck("workspaces_sealed_name_check", table),
  ],
);

/**
 * Explicit, direct workspace access for an existing Better Auth user (no invitation step).
 * Convex `role: "member"` was the only role and is implied by the row; the owner is never a row.
 * Better Auth organizations grant nothing.
 */
export const workspaceMembers = pgTable(
  "workspace_members",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    // Also serves per-workspace member listing through its leading column.
    uniqueIndex("workspace_members_workspace_id_user_id_idx").on(table.workspaceId, table.userId),
    index("workspace_members_user_id_idx").on(table.userId),
  ],
);

/**
 * Owner-set workspace defaults, at most one row per workspace (`workspace_id` is the key). A
 * missing row and every `null` column mean the documented default; `effectiveWorkspaceSettings()` in
 * `src/workspaces/access.ts` is the one place resolving them. Nested documents are typed `jsonb`
 * validated by the `contracts` schemas on write.
 *
 * Default MCP servers are the `workspace_default_mcp_servers` join table (`src/db/schema/tools.ts`),
 * so deleting a server drops it from defaults.
 */
export const workspaceSettings = pgTable(
  "workspace_settings",
  {
    workspaceId: text("workspace_id")
      .primaryKey()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    defaultModel: text("default_model"),
    titleModel: text("title_model"),
    titleDecisionsModel: text("title_decisions_model"),
    openUiRepairModel: text("open_ui_repair_model"),
    /** `null` means on. */
    enableChainOfThought: boolean("enable_chain_of_thought"),
    telemetry: jsonb("telemetry").$type<TelemetrySettings>(),
    builtinToolSets: text("builtin_tool_sets")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    disabledBuiltinToolSets: text("disabled_builtin_tool_sets")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    workerTools: text("worker_tools")
      .$type<ChatWorkerTool>()
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    routing: jsonb("routing").$type<RoutingSettings>(),
    limits: jsonb("limits").$type<LimitSettings>(),
    systemPrompt: jsonb("system_prompt").$type<SystemPromptSettings>(),
    /** How new chats format replies; `null` means the default (`DEFAULT_RESPONSE_FORMAT`). */
    responseFormat: text("response_format", { enum: RESPONSE_FORMATS }),
    /** Whether Rich UI may render sandboxed HTML/JavaScript views; `null` means off. */
    openUiHtmlView: boolean("open_ui_html_view"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    check(
      "workspace_settings_response_format_check",
      sql`${table.responseFormat} is null or ${table.responseFormat} in ('markdown', 'openui')`,
    ),
  ],
);
