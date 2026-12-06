import {
  TELEMETRY_BLOB_KINDS,
  TELEMETRY_DESTINATION_KINDS,
  TELEMETRY_LINEAGE_KINDS,
  TELEMETRY_REQUEST_STATUSES,
  TELEMETRY_SOURCES,
  type StoredTelemetryAttempt,
  type TelemetryChanges,
} from "contracts/telemetry/telemetry";
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  boolean,
  bytea,
  check,
  doublePrecision,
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
import { apiKeys } from "platform/db/schema/gateway-keys";
import { workspaces } from "platform/db/schema/workspaces";

/*
 * Gateway telemetry (`packages/observability/src/telemetry/`, docs/deprecated/Radium_Gateway/Telemetry.md): content-addressed blobs,
 * an immutable conversation tree, sessions and one row per captured request. Content and blob
 * metadata exist only sealed to the workspace owner key; shapes, hashes and timings are plaintext.
 *
 * Deletion: requests are deleted by the owner or by retention; blobs and nodes are never deleted
 * directly but collected by a per-workspace mark-and-sweep (`telemetry:gc` job) once nothing
 * references them. The request → node/blob and node → node/blob foreign keys are `NO ACTION`, so
 * a sweep can never delete something still referenced, and every referencing column is indexed
 * for those checks. A deleted chat takes its requests and sessions with it (a deleted chat must
 * never resurface as an anonymous Gateway request).
 */

const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

/**
 * Content unique per `(workspace, hash)`; `hash` is an HMAC over the workspace and the RFC 8785
 * canonical JSON. `sealed_*` are all set (content recorded) or all `null` (fingerprint only); a
 * fingerprint-only blob is upgraded in place when a later request records its content.
 */
export const telemetryBlobs = pgTable(
  "telemetry_blobs",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    hash: text("hash").notNull(),
    kind: text("kind", { enum: TELEMETRY_BLOB_KINDS }).notNull(),
    /** UTF-8 bytes of the canonical JSON, even when the content is not recorded. */
    size: integer("size").notNull(),
    /** Owner key epoch, capturing request id, capsule and envelope of `{ content, meta }`. */
    sealedEpoch: integer("sealed_epoch"),
    sealedRequestId: text("sealed_request_id"),
    sealedCapsule: bytea("sealed_capsule"),
    sealedEnvelope: bytea("sealed_envelope"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("telemetry_blobs_workspace_id_hash_key").on(table.workspaceId, table.hash),
    check(
      "telemetry_blobs_kind_check",
      sql`${table.kind} in ('message', 'system', 'tool', 'toolset', 'params', 'headers')`,
    ),
    check(
      "telemetry_blobs_sealed_check",
      sql`(${table.sealedEpoch} is null) = (${table.sealedCapsule} is null) and (${table.sealedEpoch} is null) = (${table.sealedEnvelope} is null) and (${table.sealedEpoch} is null) = (${table.sealedRequestId} is null)`,
    ),
  ],
);

export type TelemetryBlobRow = typeof telemetryBlobs.$inferSelect;

/** Ordered tool membership of a `toolset` blob, written once with the toolset. */
export const telemetryToolsetTools = pgTable(
  "telemetry_toolset_tools",
  {
    toolsetId: text("toolset_id")
      .notNull()
      .references(() => telemetryBlobs.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    toolId: text("tool_id")
      .notNull()
      .references(() => telemetryBlobs.id),
  },
  (table) => [
    primaryKey({ columns: [table.toolsetId, table.position] }),
    index("telemetry_toolset_tools_tool_id_idx").on(table.toolId),
  ],
);

/**
 * Immutable conversation tree. A node is one message at one position; `hash` chains the parent
 * hash and the message blob hash, so shared prefixes are stored once and rollbacks add siblings
 * instead of replacing history.
 */
export const telemetryNodes = pgTable(
  "telemetry_nodes",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    hash: text("hash").notNull(),
    parentId: text("parent_id").references((): AnyPgColumn => telemetryNodes.id),
    blobId: text("blob_id")
      .notNull()
      .references(() => telemetryBlobs.id),
    /** 1-based message count from the root. */
    depth: integer("depth").notNull(),
    /** Who first produced this message: the client (`input`) or the model (`output`). */
    origin: text("origin", { enum: ["input", "output"] }).notNull(),
  },
  (table) => [
    uniqueIndex("telemetry_nodes_workspace_id_hash_key").on(table.workspaceId, table.hash),
    index("telemetry_nodes_parent_id_idx")
      .on(table.parentId)
      .where(sql`${table.parentId} is not null`),
    index("telemetry_nodes_blob_id_idx").on(table.blobId),
    check("telemetry_nodes_origin_check", sql`${table.origin} in ('input', 'output')`),
  ],
);

export type TelemetryNodeRow = typeof telemetryNodes.$inferSelect;

/** A conversation or agent run grouped by its routing session key. */
export const telemetrySessions = pgTable(
  "telemetry_sessions",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    /** Parent session key for subagents (`x-parent-session-id`). */
    parentKey: text("parent_key"),
    chatId: text("chat_id").references(() => chats.id, { onDelete: "cascade" }),
    startedAt: timestamptz("started_at").notNull(),
  },
  (table) => [
    uniqueIndex("telemetry_sessions_workspace_id_key_key").on(table.workspaceId, table.key),
    index("telemetry_sessions_workspace_id_started_at_idx").on(
      table.workspaceId,
      table.startedAt.desc(),
      table.id.desc(),
    ),
    index("telemetry_sessions_workspace_id_parent_key_idx")
      .on(table.workspaceId, table.parentKey)
      .where(sql`${table.parentKey} is not null`),
    index("telemetry_sessions_chat_id_idx")
      .on(table.chatId)
      .where(sql`${table.chatId} is not null`),
  ],
);

export type TelemetrySessionRow = typeof telemetrySessions.$inferSelect;

/**
 * One captured Gateway request: pointers into blobs and nodes plus routing, timing and usage.
 * Idempotent by `(workspace, request_id)`. `credential_id` and `lineage_request_id` are plain
 * attribution (no foreign key): credentials and requests may be deleted while history keeps
 * pointing at them, and readers treat a missing row as none.
 */
export const telemetryRequests = pgTable(
  "telemetry_requests",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** Gateway request id; the capture idempotency key and the AAD parent of sealed content. */
    requestId: text("request_id").notNull(),
    source: text("source", { enum: TELEMETRY_SOURCES }).notNull(),
    apiKeyId: text("api_key_id").references(() => apiKeys.id, { onDelete: "set null" }),
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
    chatId: text("chat_id").references(() => chats.id, { onDelete: "cascade" }),
    sessionId: text("session_id").references(() => telemetrySessions.id, {
      onDelete: "set null",
    }),
    /** Model slug requested by the client. */
    model: text("model").notNull(),
    /** Final provider and credential (the committed attempt, or the last failed one). */
    provider: text("provider"),
    credentialId: text("credential_id"),
    stream: boolean("stream").notNull(),
    status: text("status", { enum: TELEMETRY_REQUEST_STATUSES }).notNull(),
    canceled: boolean("canceled").notNull().default(false),
    startedAt: timestamptz("started_at").notNull(),
    endedAt: timestamptz("ended_at").notNull(),
    durationMs: doublePrecision("duration_ms").notNull(),
    ttftMs: doublePrecision("ttft_ms"),
    generationMs: doublePrecision("generation_ms"),
    finishReason: text("finish_reason"),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    totalTokens: integer("total_tokens"),
    reasoningTokens: integer("reasoning_tokens"),
    cacheReadTokens: integer("cache_read_tokens"),
    cacheWriteTokens: integer("cache_write_tokens"),
    cacheWrite1hTokens: integer("cache_write_1h_tokens"),
    requestedServiceTier: text("requested_service_tier"),
    servedServiceTier: text("served_service_tier"),
    estimatedCost: doublePrecision("estimated_cost"),
    reportedCost: doublePrecision("reported_cost"),
    upstreamInferenceCost: doublePrecision("upstream_inference_cost"),
    /** Upstream response id, for matching provider logs. */
    providerGenerationId: text("provider_generation_id"),
    /** `{ error, attempts }` sealed to the owner key with the request's capsule. */
    sealedErrorEpoch: integer("sealed_error_epoch"),
    sealedErrorCapsule: bytea("sealed_error_capsule"),
    sealedErrorEnvelope: bytea("sealed_error_envelope"),
    attempts: jsonb("attempts").$type<StoredTelemetryAttempt[]>().notNull(),
    /** Last client message node; `null` when the request had no conversation messages. */
    inputNodeId: text("input_node_id").references(() => telemetryNodes.id),
    /** Model output node, a child of the input node. */
    outputNodeId: text("output_node_id").references(() => telemetryNodes.id),
    /** Leading system/developer messages, stored apart from the conversation chain. */
    systemBlobId: text("system_blob_id").references(() => telemetryBlobs.id),
    toolsetBlobId: text("toolset_blob_id").references(() => telemetryBlobs.id),
    /** Raw request body without `messages` and `tools`: model, sampling, flags, metadata. */
    paramsBlobId: text("params_blob_id").references(() => telemetryBlobs.id),
    /** Allowlisted client headers; never credentials. */
    headersBlobId: text("headers_blob_id").references(() => telemetryBlobs.id),
    recordsInputs: boolean("records_inputs").notNull(),
    recordsOutputs: boolean("records_outputs").notNull(),
    lineageKind: text("lineage_kind", { enum: TELEMETRY_LINEAGE_KINDS }).notNull(),
    lineageRequestId: text("lineage_request_id"),
    lineageDepth: integer("lineage_depth"),
    changes: jsonb("changes").$type<TelemetryChanges>(),
  },
  (table) => [
    uniqueIndex("telemetry_requests_workspace_id_request_id_key").on(
      table.workspaceId,
      table.requestId,
    ),
    // Owner lists and summaries: newest first, keyset on (started_at, id).
    index("telemetry_requests_workspace_id_started_at_idx").on(
      table.workspaceId,
      table.startedAt.desc(),
      table.id.desc(),
    ),
    index("telemetry_requests_session_id_started_at_idx")
      .on(table.sessionId, table.startedAt.desc(), table.id.desc())
      .where(sql`${table.sessionId} is not null`),
    index("telemetry_requests_chat_id_idx")
      .on(table.chatId)
      .where(sql`${table.chatId} is not null`),
    // Lineage lookups and the sweep's reference checks.
    index("telemetry_requests_input_node_id_idx")
      .on(table.inputNodeId)
      .where(sql`${table.inputNodeId} is not null`),
    index("telemetry_requests_output_node_id_idx")
      .on(table.outputNodeId)
      .where(sql`${table.outputNodeId} is not null`),
    index("telemetry_requests_system_blob_id_idx")
      .on(table.systemBlobId)
      .where(sql`${table.systemBlobId} is not null`),
    index("telemetry_requests_toolset_blob_id_idx")
      .on(table.toolsetBlobId)
      .where(sql`${table.toolsetBlobId} is not null`),
    index("telemetry_requests_params_blob_id_idx")
      .on(table.paramsBlobId)
      .where(sql`${table.paramsBlobId} is not null`),
    index("telemetry_requests_headers_blob_id_idx")
      .on(table.headersBlobId)
      .where(sql`${table.headersBlobId} is not null`),
    check("telemetry_requests_source_check", sql`${table.source} in ('chatroom', 'gateway')`),
    check("telemetry_requests_status_check", sql`${table.status} in ('ok', 'error', 'aborted')`),
    check(
      "telemetry_requests_lineage_kind_check",
      sql`${table.lineageKind} in ('root', 'continue', 'retry', 'rewrite', 'branch', 'compacted')`,
    ),
    check(
      "telemetry_requests_sealed_error_check",
      sql`(${table.sealedErrorEpoch} is null) = (${table.sealedErrorCapsule} is null) and (${table.sealedErrorEpoch} is null) = (${table.sealedErrorEnvelope} is null)`,
    ),
    // A Chatroom request is always attributed to its chat (until the chat is deleted with it).
    check(
      "telemetry_requests_chatroom_check",
      sql`${table.source} = 'gateway' or ${table.chatId} is not null`,
    ),
  ],
);

export type TelemetryRequestRow = typeof telemetryRequests.$inferSelect;

/**
 * Workspace export destinations. Header values live in the Secret Store
 * (`workspace:{ws}:telemetry:{destination}`, name `headers`); `has_headers` only says whether any
 * are stored. The API key filters are plain id arrays: keys are revoked, never deleted, and both
 * lists are validated against the workspace's keys on every write.
 */
export const telemetryDestinations = pgTable(
  "telemetry_destinations",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: TELEMETRY_DESTINATION_KINDS }).notNull(),
    name: text("name").notNull(),
    endpoint: text("endpoint").notNull(),
    hasHeaders: boolean("has_headers").notNull().default(false),
    enabled: boolean("enabled").notNull(),
    /** Strip messages, system instructions, tool definitions and output from exports. */
    privacyMode: boolean("privacy_mode").notNull(),
    /** 0..1; decided per session key so whole sessions are kept or dropped together. */
    samplingRate: doublePrecision("sampling_rate").notNull(),
    includeApiKeys: text("include_api_keys")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    excludeApiKeys: text("exclude_api_keys")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    lastDeliveryAt: timestamptz("last_delivery_at"),
    lastError: text("last_error"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    index("telemetry_destinations_workspace_id_idx").on(table.workspaceId, table.createdAt),
    check("telemetry_destinations_kind_check", sql`${table.kind} in ('otlp', 'webhook')`),
    check(
      "telemetry_destinations_sampling_rate_check",
      sql`${table.samplingRate} >= 0 and ${table.samplingRate} <= 1`,
    ),
  ],
);

export type TelemetryDestinationRow = typeof telemetryDestinations.$inferSelect;
