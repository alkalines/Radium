import type {
  AcpAgentCapabilities,
  AcpAgentDefaults,
  AcpAuthMethod,
  AcpProviderReport,
  AcpSandbox,
  AcpTurnUsage,
  AcpUsage,
} from "contracts/acp/contract";
import {
  ACP_AGENT_SOURCES,
  ACP_AGENT_STATUSES,
  ACP_BACKENDS,
  ACP_COMMAND_KINDS,
  ACP_COMMAND_STATUSES,
  ACP_HISTORY_KINDS,
  ACP_INTERACTION_KINDS,
  ACP_INTERACTION_STATUSES,
  ACP_PROFILES,
  ACP_SESSION_STATUSES,
  ACP_STOP_REASONS,
} from "contracts/acp/contract";
import { SANDBOX_REASONS, type SandboxReason } from "contracts/worker/presence";
import { CHAT_SCOPES } from "contracts/chatroom/chat";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  bytea,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { user } from "platform/db/schema/auth";
import { chats } from "platform/db/schema/chats";
import { workers } from "platform/db/schema/workers";
import { workspaces } from "platform/db/schema/workspaces";

/*
 * ACP tables (`src/acp/`, `src/usage/`). Only durable intent and metadata live here: frames and
 * warmth are Valkey (`src/acp/stream.ts`), conversation content stays in the agent on its Worker.
 * Every ACP chat is end-to-end encrypted: commands, interaction requests and answers, titles and
 * errors are boxes the server cannot open (docs/deprecated/E2EE/Data.md "ACP").
 */

const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

type EnvEntry = { name: string; value: string };

/**
 * Owner-defined launch configuration, shared by every Worker in the workspace and signed by the
 * owner (`authorization_*`, `acpAgentDefinitionStatement`). Deleting one never rewrites Sessions.
 */
export const acpAgents = pgTable(
  "acp_agents",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    agentId: text("agent_id").notNull(),
    name: text("name").notNull(),
    command: text("command").notNull(),
    args: text("args").array().notNull(),
    env: jsonb("env").$type<EnvEntry[]>().notNull(),
    gateway: jsonb("gateway").$type<{ enabled: boolean; env: EnvEntry[] }>(),
    /** Docker Sandboxes backend beside the host launch line; `null` = host-only definition. */
    sandbox: jsonb("sandbox").$type<AcpSandbox>(),
    enabled: boolean("enabled").notNull(),
    source: text("source", { enum: ACP_AGENT_SOURCES }).notNull(),
    icon: text("icon"),
    version: text("version"),
    authorizationIssuedAt: bigint("authorization_issued_at", { mode: "number" }).notNull(),
    authorizationSignerKeyId: text("authorization_signer_key_id").notNull(),
    authorizationSignature: bytea("authorization_signature").notNull(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("acp_agents_workspace_id_agent_id_key").on(table.workspaceId, table.agentId),
    check("acp_agents_source_check", sql`${table.source} in ('registry', 'custom')`),
  ],
);

export type AcpAgentRow = typeof acpAgents.$inferSelect;

/**
 * Agent availability on one Worker, written only by that Worker (`reportAgents`). `defaults` are
 * the agent's last advertised config and commands, for draft Composer controls.
 */
export const workerAgents = pgTable(
  "worker_agents",
  {
    workerId: text("worker_id")
      .notNull()
      .references(() => workers.id, { onDelete: "cascade" }),
    agentId: text("agent_id").notNull(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    version: text("version").notNull(),
    icon: text("icon"),
    source: text("source", { enum: ACP_AGENT_SOURCES }).notNull(),
    status: text("status", { enum: ACP_AGENT_STATUSES }).notNull(),
    capabilities: jsonb("capabilities").$type<AcpAgentCapabilities>().notNull(),
    authMethods: jsonb("auth_methods").$type<AcpAuthMethod[]>().notNull(),
    /**
     * Configurable providers listed at probe time (`providers/list`, non-secret fields).
     * `null` when the agent advertises no providers capability (env-template form only).
     */
    providers: jsonb("providers").$type<AcpProviderReport[]>(),
    defaults: jsonb("defaults").$type<AcpAgentDefaults>(),
    /**
     * The report's Docker Sandboxes passthrough (`report.sandbox`): availability and its fixed
     * reason code, independent of the host-probe `status` above. `null` when the Worker reported
     * no sandbox state for this agent (older Worker, or a host-only definition).
     */
    sandboxAvailable: boolean("sandbox_available"),
    sandboxReason: text("sandbox_reason", { enum: SANDBOX_REASONS }).$type<SandboxReason>(),
    /** Last agent session index sync on this Worker (`syncSessions`). */
    sessionsSync: jsonb("sessions_sync").$type<{
      status: "running" | "done" | "failed";
      at: number;
      count?: number;
      truncated?: boolean;
      error?: string;
    }>(),
    checkedAt: timestamptz("checked_at").notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.workerId, table.agentId] }),
    index("worker_agents_workspace_id_agent_id_idx").on(table.workspaceId, table.agentId),
    check(
      "worker_agents_status_check",
      sql`${table.status} in ('ready', 'needs_auth', 'unavailable', 'failed')`,
    ),
    check(
      "worker_agents_sandbox_reason_check",
      sql`${table.sandboxReason} is null or ${table.sandboxReason} in ('sandbox_unavailable', 'sandbox_too_old', 'sandbox_create_failed', 'sandbox_command_missing', 'sandbox_binding_unavailable', 'sandbox_kit_unconfigured')`,
    ),
  ],
);

export type WorkerAgentRow = typeof workerAgents.$inferSelect;

/**
 * The ACP side of a chat: its immutable binding to one agent session on one Worker and a small
 * lifecycle record. A chat is an ACP chat exactly when this row exists. Frequent changes (usage,
 * status) stay here rather than on `chats`, which only turn boundaries touch.
 *
 * `binding_*` is the creator's signature over the chat's audience (`acpBindingStatement`); Workers
 * execute nothing without one. `session_proof_*` proves who bound `session_id`. `stream_*` is the
 * Worker-signed capsule of the current frame epoch (`epoch`), written once per epoch.
 */
export const acpSessions = pgTable(
  "acp_sessions",
  {
    chatId: text("chat_id")
      .primaryKey()
      .references(() => chats.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    workerId: text("worker_id")
      .notNull()
      .references(() => workers.id, { onDelete: "cascade" }),
    agentId: text("agent_id").notNull(),
    profile: text("profile", { enum: ACP_PROFILES }).notNull(),
    /** Where the agent process runs, chosen per Session and signed into the binding. */
    backend: text("backend", { enum: ACP_BACKENDS }).notNull().default("host"),
    agentVersion: text("agent_version").notNull(),
    cwd: text("cwd").notNull(),
    sessionId: text("session_id"),
    status: text("status", { enum: ACP_SESSION_STATUSES }).notNull(),
    epoch: integer("epoch").notNull().default(0),
    streamCapsule: bytea("stream_capsule"),
    streamCapsuleChatEpoch: integer("stream_capsule_chat_epoch"),
    streamSignature: bytea("stream_signature"),
    stopReason: text("stop_reason", { enum: ACP_STOP_REASONS }),
    /** The agent's error sealed to chat key `sealed_error_epoch`. */
    sealedError: bytea("sealed_error"),
    sealedErrorEpoch: integer("sealed_error_epoch"),
    usage: jsonb("usage").$type<AcpUsage>(),
    turnUsage: jsonb("turn_usage").$type<AcpTurnUsage>(),
    history: text("history", { enum: ACP_HISTORY_KINDS }).notNull().default("none"),
    /** Who sent the running prompt (notifications); cleared with the account. */
    turnBy: text("turn_by").references(() => user.id, { onDelete: "set null" }),
    /** A user renamed the chat: agent titles no longer replace it. */
    userTitled: boolean("user_titled").notNull().default(false),
    bindingVersion: integer("binding_version"),
    bindingScope: text("binding_scope", { enum: CHAT_SCOPES }),
    bindingMembers: text("binding_members").array(),
    bindingSignerKeyId: text("binding_signer_key_id"),
    bindingSignature: bytea("binding_signature"),
    sessionProofKind: text("session_proof_kind", { enum: ["worker", "import"] }),
    sessionProofSignerKeyId: text("session_proof_signer_key_id"),
    sessionProofSignature: bytea("session_proof_signature"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    index("acp_sessions_worker_id_status_idx").on(table.workerId, table.status),
    // A session id binds to one chat per (Worker, agent); different agents may reuse ids.
    uniqueIndex("acp_sessions_worker_id_agent_id_session_id_key")
      .on(table.workerId, table.agentId, table.sessionId)
      .where(sql`${table.sessionId} is not null`),
    // Gateway calls and local usage carry an agent session id but no Worker.
    index("acp_sessions_workspace_id_session_id_idx")
      .on(table.workspaceId, table.sessionId)
      .where(sql`${table.sessionId} is not null`),
    check(
      "acp_sessions_status_check",
      sql`${table.status} in ('starting', 'idle', 'running', 'awaiting', 'failed', 'ended')`,
    ),
    check("acp_sessions_profile_check", sql`${table.profile} in ('native', 'gateway')`),
    check("acp_sessions_backend_check", sql`${table.backend} in ('host', 'sandbox')`),
    check(
      "acp_sessions_binding_check",
      sql`(${table.bindingVersion} is null) = (${table.bindingSignature} is null) and (${table.bindingVersion} is null) = (${table.bindingScope} is null)`,
    ),
    check(
      "acp_sessions_sealed_error_check",
      sql`(${table.sealedError} is null) = (${table.sealedErrorEpoch} is null)`,
    ),
    check(
      "acp_sessions_stream_check",
      sql`(${table.streamCapsule} is null) = (${table.streamSignature} is null) and (${table.streamCapsule} is null) = (${table.streamCapsuleChatEpoch} is null)`,
    ),
    check(
      "acp_sessions_session_proof_check",
      sql`(${table.sessionProofKind} is null) = (${table.sessionProofSignature} is null) and (${table.sessionProofKind} = 'import') = (${table.sessionProofSignerKeyId} is not null)`,
    ),
  ],
);

export type AcpSessionRow = typeof acpSessions.$inferSelect;

/**
 * Durable browser → Worker intent: a sealed, issuer-signed command, erased when its Worker claims
 * it. Session-level commands cascade with their chat; `close`/`delete` have no chat (it was
 * deleted) and carry the binding snapshot `target` instead. `client_id` (the signed one) makes a
 * double submission a no-op per Worker. `fork_target_chat_id` names a fork's new chat, which the
 * sealed payload names only for the Worker.
 */
export const acpCommands = pgTable(
  "acp_commands",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    workerId: text("worker_id")
      .notNull()
      .references(() => workers.id, { onDelete: "cascade" }),
    chatId: text("chat_id").references(() => chats.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ACP_COMMAND_KINDS }).notNull(),
    /** Agent-level kinds: the agent, for debouncing `sync_sessions`. */
    agentId: text("agent_id"),
    clientId: text("client_id").notNull(),
    payload: bytea("payload"),
    signature: bytea("signature"),
    signerKeyId: text("signer_key_id").notNull(),
    target: jsonb("target").$type<Record<string, unknown>>(),
    forkTargetChatId: text("fork_target_chat_id").references(() => chats.id, {
      onDelete: "set null",
    }),
    byUserId: text("by_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    status: text("status", { enum: ACP_COMMAND_STATUSES }).notNull(),
    error: text("error"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    claimedAt: timestamptz("claimed_at"),
    finishedAt: timestamptz("finished_at"),
  },
  (table) => [
    uniqueIndex("acp_commands_worker_id_client_id_key").on(table.workerId, table.clientId),
    index("acp_commands_worker_id_status_idx").on(table.workerId, table.status, table.createdAt),
    index("acp_commands_chat_id_status_idx").on(table.chatId, table.status),
    index("acp_commands_status_finished_at_idx").on(table.status, table.finishedAt),
    check(
      "acp_commands_status_check",
      sql`${table.status} in ('pending', 'claimed', 'done', 'failed')`,
    ),
    // The sealed payload exists exactly while the command waits for its Worker.
    check(
      "acp_commands_payload_check",
      sql`(${table.payload} is null) = (${table.status} <> 'pending') and (${table.payload} is null) = (${table.signature} is null)`,
    ),
  ],
);

export type AcpCommandRow = typeof acpCommands.$inferSelect;

/**
 * A blocking agent request (permission or elicitation) sealed by the Worker to the chat key, and
 * the first user's sealed, signed answer. `pending` → `answered` (durable decision) → `resolved`
 * once the agent got it, or `cancelled`.
 */
export const acpInteractions = pgTable(
  "acp_interactions",
  {
    id: text("id").primaryKey(),
    chatId: text("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    workerId: text("worker_id")
      .notNull()
      .references(() => workers.id, { onDelete: "cascade" }),
    requestKey: text("request_key").notNull(),
    kind: text("kind", { enum: ACP_INTERACTION_KINDS }).notNull(),
    sealedRequest: bytea("sealed_request").notNull(),
    sealedRequestEpoch: integer("sealed_request_epoch").notNull(),
    requestSignature: bytea("request_signature").notNull(),
    status: text("status", { enum: ACP_INTERACTION_STATUSES }).notNull(),
    sealedAnswer: bytea("sealed_answer"),
    answerSignature: bytea("answer_signature"),
    answerSignerKeyId: text("answer_signer_key_id"),
    answeredBy: text("answered_by").references(() => user.id, { onDelete: "set null" }),
    answeredAt: timestamptz("answered_at"),
    resolvedAt: timestamptz("resolved_at"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("acp_interactions_chat_id_request_key_key").on(table.chatId, table.requestKey),
    index("acp_interactions_chat_id_status_idx").on(table.chatId, table.status),
    index("acp_interactions_worker_id_status_idx").on(table.workerId, table.status),
    index("acp_interactions_status_resolved_at_idx").on(table.status, table.resolvedAt),
    check(
      "acp_interactions_status_check",
      sql`${table.status} in ('pending', 'answered', 'resolved', 'cancelled')`,
    ),
    check(
      "acp_interactions_answer_check",
      sql`(${table.sealedAnswer} is null) = (${table.answerSignature} is null) and (${table.sealedAnswer} is null) = (${table.answerSignerKeyId} is null)`,
    ),
  ],
);

export type AcpInteractionRow = typeof acpInteractions.$inferSelect;

/**
 * Owner-only index of the sessions each list-capable agent has on each Worker, without content.
 * Titles are sealed to the workspace owner key by the Worker; `title_tag` lets the Worker diff
 * without the server seeing titles. `chat_id` links a session Radium opened.
 */
export const acpAgentSessions = pgTable(
  "acp_agent_sessions",
  {
    workerId: text("worker_id")
      .notNull()
      .references(() => workers.id, { onDelete: "cascade" }),
    agentId: text("agent_id").notNull(),
    sessionId: text("session_id").notNull(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    cwd: text("cwd").notNull(),
    sealedTitle: bytea("sealed_title"),
    sealedTitleEpoch: integer("sealed_title_epoch"),
    titleTag: text("title_tag"),
    /** The agent's own last-update time of the session. */
    updatedAt: timestamptz("updated_at").notNull(),
    chatId: text("chat_id").references(() => chats.id, { onDelete: "set null" }),
  },
  (table) => [
    primaryKey({ columns: [table.workerId, table.agentId, table.sessionId] }),
    index("acp_agent_sessions_workspace_id_agent_id_updated_at_idx").on(
      table.workspaceId,
      table.agentId,
      table.updatedAt.desc(),
      table.sessionId,
    ),
    // Home lists the sessions Radium has not opened, newest first, per workspace or folder.
    index("acp_agent_sessions_unopened_idx")
      .on(table.workspaceId, table.updatedAt.desc(), table.workerId, table.agentId, table.sessionId)
      .where(sql`${table.chatId} is null`),
    index("acp_agent_sessions_unopened_cwd_idx")
      .on(table.workerId, table.cwd, table.updatedAt.desc())
      .where(sql`${table.chatId} is null`),
    index("acp_agent_sessions_chat_id_idx")
      .on(table.chatId)
      .where(sql`${table.chatId} is not null`),
    check(
      "acp_agent_sessions_sealed_title_check",
      sql`(${table.sealedTitle} is null) = (${table.sealedTitleEpoch} is null)`,
    ),
  ],
);

export type AcpAgentSessionRow = typeof acpAgentSessions.$inferSelect;
