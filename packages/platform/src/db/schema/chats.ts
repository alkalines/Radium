import { CHAT_INTERRUPTION_KINDS, CHAT_SCOPES } from "contracts/chatroom/chat";
import { RESPONSE_FORMATS } from "contracts/chatroom/response-format";
import {
  WORKER_EXECUTION_TARGETS,
  type ChatWorkerGrant,
  type ChatWorkerTool,
} from "contracts/worker/chat-tools";
import { CHAT_WRAP_RECIPIENTS } from "contracts/e2ee/chat-keys";
import { sql } from "drizzle-orm";
import {
  boolean,
  bytea,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { user } from "./auth";
import { projects } from "./projects";
import { workers } from "./workers";
import { workspaces } from "./workspaces";

/*
 * Chatroom tables (`src/chats/`). Every chat is end-to-end encrypted: the importer only takes
 * post-cutover data, where plaintext chat writes had stopped, so titles, queued prompts and
 * messages exist only as boxes the server cannot open (docs/deprecated/E2EE/Data.md). AAD strings keep the
 * Convex table names (`aisdk_chats`, `chat_messages`, `e2ee_capsules`), whatever the SQL names.
 */

/**
 * A conversation in a workspace. `scope`: `personal` (creator only, even the workspace owner
 * cannot see it), `shared` (creator plus `chat_members`), `workspace` (everyone in it).
 *
 * The creator cascades: deleting an account deletes the chats it created, like the rest of its
 * data. A deleted Project leaves its chats unfiled.
 */
export const chats = pgTable(
  "chats",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    scope: text("scope", { enum: CHAT_SCOPES }).notNull(),
    projectId: text("project_id").references(() => projects.id, { onDelete: "set null" }),
    /** Client-chosen AAD parent of everything sealed for this chat. */
    e2eeId: text("e2ee_id").notNull(),
    /** Current `e2ee_chat_keys` epoch; epochs are contiguous from 1. */
    keyEpoch: integer("key_epoch").notNull(),
    /** A recipient lost access: the next writer must start a new key epoch first. */
    rekey: boolean("rekey").notNull().default(false),
    /** `{ title, emoji }` JSON sealed to chat key `sealed_title_epoch`. */
    sealedTitle: bytea("sealed_title"),
    sealedTitleEpoch: integer("sealed_title_epoch"),
    /** The queued first prompt sealed to chat key `sealed_queue_epoch`; cleared by the first turn. */
    sealedQueue: bytea("sealed_queue"),
    sealedQueueEpoch: integer("sealed_queue_epoch"),
    pinnedAt: timestamp("pinned_at", { withTimezone: true, mode: "date" }),
    lastInteractionAt: timestamp("last_interaction_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    /**
     * The running generation's resumable stream (`POST /api/chat`); at most one per chat. Cleared
     * in the same transaction that saves the reply.
     */
    activeStreamId: text("active_stream_id"),
    /** How the latest request stopped short, if it did; never carries error text. */
    interruption: text("interruption", { enum: CHAT_INTERRUPTION_KINDS }),
    /**
     * Per-chat tool override: `null` inherits the workspace defaults. Both lists are set together
     * (opt-in sets, switched-off default-on sets); the override's MCP servers are `chat_mcp_servers`.
     */
    builtinToolSets: text("builtin_tool_sets").array(),
    disabledBuiltinToolSets: text("disabled_builtin_tool_sets").array(),
    /**
     * The chat's Worker selection (owner-set, `src/workers/selection.ts`): `worker_tools` `null`
     * means none. `worker_id` may be unset while tools are chosen; `worker_directory` is derived
     * server-side; `worker_grant` is the owner's signed standing Read grant, dropped by every
     * selection change. `worker_execution_target` is `sandbox` only when the owner chose Docker
     * Sandbox execution; `null` (or `host`) means host execution, never a sandbox.
     */
    workerId: text("worker_id").references(() => workers.id, { onDelete: "set null" }),
    workerDirectory: text("worker_directory"),
    workerTools: text("worker_tools").$type<ChatWorkerTool>().array(),
    workerExecutionTarget: text("worker_execution_target", { enum: WORKER_EXECUTION_TARGETS }),
    workerGrant: jsonb("worker_grant").$type<ChatWorkerGrant>(),
    /** How replies are formatted (Rich UI or Markdown only); `null` inherits the workspace default. */
    responseFormat: text("response_format", { enum: RESPONSE_FORMATS }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    // Home pages: every visible chat of a workspace, newest first (keyset on time, id).
    index("chats_workspace_id_last_interaction_at_idx").on(
      table.workspaceId,
      table.lastInteractionAt.desc(),
      table.id.desc(),
    ),
    index("chats_workspace_id_user_id_idx").on(table.workspaceId, table.userId),
    index("chats_workspace_id_pinned_at_idx")
      .on(table.workspaceId, table.pinnedAt.desc())
      .where(sql`${table.pinnedAt} is not null`),
    index("chats_project_id_last_interaction_at_idx").on(
      table.projectId,
      table.lastInteractionAt.desc(),
      table.id.desc(),
    ),
    index("chats_user_id_idx").on(table.userId),
    // The reaper scans only running generations.
    index("chats_active_stream_id_idx")
      .on(table.id)
      .where(sql`${table.activeStreamId} is not null`),
    check("chats_scope_check", sql`${table.scope} in ('personal', 'shared', 'workspace')`),
    check(
      "chats_sealed_title_check",
      sql`(${table.sealedTitle} is null) = (${table.sealedTitleEpoch} is null)`,
    ),
    check(
      "chats_sealed_queue_check",
      sql`(${table.sealedQueue} is null) = (${table.sealedQueueEpoch} is null)`,
    ),
    check("chats_key_epoch_check", sql`${table.keyEpoch} >= 1`),
    check(
      "chats_tool_override_check",
      sql`(${table.builtinToolSets} is null) = (${table.disabledBuiltinToolSets} is null)`,
    ),
    check(
      "chats_worker_execution_target_check",
      sql`${table.workerExecutionTarget} is null or ${table.workerExecutionTarget} in ('host', 'sandbox')`,
    ),
    check(
      "chats_response_format_check",
      sql`${table.responseFormat} is null or ${table.responseFormat} in ('markdown', 'openui')`,
    ),
  ],
);

/**
 * Members of a `shared` chat other than its creator: grants visibility. Rows of a user removed
 * from the workspace are deleted with the removal (and the chat flagged for rekey).
 */
export const chatMembers = pgTable(
  "chat_members",
  {
    chatId: text("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** The chat's workspace, so a member removal finds their rows without a join. */
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ name: "chat_members_pkey", columns: [table.chatId, table.userId] }),
    index("chat_members_workspace_id_user_id_idx").on(table.workspaceId, table.userId),
  ],
);

/** The capsule of one sealed write batch (a turn or client write); messages name it. */
export const e2eeCapsules = pgTable(
  "e2ee_capsules",
  {
    id: text("id").primaryKey(),
    chatId: text("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    capsuleId: text("capsule_id").notNull(),
    chatEpoch: integer("chat_epoch").notNull(),
    capsule: bytea("capsule").notNull(),
  },
  (table) => [
    uniqueIndex("e2ee_capsules_chat_id_capsule_id_key").on(table.chatId, table.capsuleId),
  ],
);

/**
 * One AI SDK UI message per row, ordered by `position` (0-based), sealed under the capsule
 * `capsule_id` of the write batch that stored it. `message_id` is the AAD record; `revision` lets a
 * save skip unchanged rows without reading content. Rows carry no access data: callers authorize
 * the chat first.
 */
export const chatMessages = pgTable(
  "chat_messages",
  {
    id: text("id").primaryKey(),
    chatId: text("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    messageId: text("message_id").notNull(),
    revision: integer("revision").notNull(),
    capsuleId: text("capsule_id").notNull(),
    envelope: bytea("envelope").notNull(),
  },
  (table) => [
    uniqueIndex("chat_messages_chat_id_position_key").on(table.chatId, table.position),
    foreignKey({
      name: "chat_messages_capsule_fk",
      columns: [table.chatId, table.capsuleId],
      foreignColumns: [e2eeCapsules.chatId, e2eeCapsules.capsuleId],
    }).onDelete("cascade"),
    check("chat_messages_position_check", sql`${table.position} >= 0`),
  ],
);

/**
 * Public half of one chat key epoch, signed by the identity that created it (absent only while a
 * chat created on a locked device waits for its creator to sign). `binding_signature` binds the
 * epoch to the chat id and its audience; `binding_members` is the raw picked member list it
 * signed. `signer_user_id` has no foreign key: it labels historical signatures, which stay in the
 * chat after the signer's account is gone.
 */
export const e2eeChatKeys = pgTable(
  "e2ee_chat_keys",
  {
    id: text("id").primaryKey(),
    chatId: text("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    epoch: integer("epoch").notNull(),
    keyId: text("key_id").notNull(),
    suite: integer("suite").notNull(),
    publicKey: bytea("public_key").notNull(),
    signerUserId: text("signer_user_id"),
    signerKeyId: text("signer_key_id"),
    signature: bytea("signature"),
    bindingSignature: bytea("binding_signature"),
    bindingMembers: text("binding_members").array(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("e2ee_chat_keys_chat_id_epoch_key").on(table.chatId, table.epoch),
    check(
      "e2ee_chat_keys_signer_check",
      sql`(${table.signature} is null) = (${table.signerKeyId} is null) and (${table.signature} is null) = (${table.signerUserId} is null) and (${table.bindingSignature} is null or ${table.signature} is not null)`,
    ),
  ],
);

/**
 * One chat key epoch's seed sealed to a workspace member key epoch (`workspace` wraps of
 * workspace chats) or to one identity. One wrap per recipient key and chat epoch.
 */
export const e2eeChatKeyWraps = pgTable(
  "e2ee_chat_key_wraps",
  {
    id: text("id").primaryKey(),
    chatId: text("chat_id").notNull(),
    /** The chat's workspace, so the owner's rewrap after a rotation pages its stale wraps. */
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    chatEpoch: integer("chat_epoch").notNull(),
    recipient: text("recipient", { enum: CHAT_WRAP_RECIPIENTS }).notNull(),
    /** Set for `identity` wraps. */
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    /** Set for `workspace` wraps. */
    workspaceEpoch: integer("workspace_epoch"),
    recipientKeyId: text("recipient_key_id").notNull(),
    sealed: bytea("sealed").notNull(),
  },
  (table) => [
    foreignKey({
      name: "e2ee_chat_key_wraps_epoch_fk",
      columns: [table.chatId, table.chatEpoch],
      foreignColumns: [e2eeChatKeys.chatId, e2eeChatKeys.epoch],
    }).onDelete("cascade"),
    uniqueIndex("e2ee_chat_key_wraps_recipient_key").on(
      table.chatId,
      table.chatEpoch,
      table.recipientKeyId,
    ),
    index("e2ee_chat_key_wraps_workspace_epoch_idx")
      .on(table.workspaceId, table.workspaceEpoch)
      .where(sql`${table.recipient} = 'workspace'`),
    check(
      "e2ee_chat_key_wraps_recipient_check",
      sql`(${table.recipient} = 'identity' and ${table.userId} is not null and ${table.workspaceEpoch} is null) or (${table.recipient} = 'workspace' and ${table.userId} is null and ${table.workspaceEpoch} is not null)`,
    ),
  ],
);

export type ChatRow = typeof chats.$inferSelect;
export type ChatMessageRow = typeof chatMessages.$inferSelect;
export type E2eeChatKeyRow = typeof e2eeChatKeys.$inferSelect;
export type E2eeChatKeyWrapRow = typeof e2eeChatKeyWraps.$inferSelect;
