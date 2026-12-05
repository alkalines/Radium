import { WORKER_CHAT_STAGES, WORKER_TASK_STATUSES } from "contracts/worker/tasks";
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  boolean,
  bytea,
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { user } from "./auth";
import { chats } from "./chats";
import { apiKeys } from "./gateway-keys";
import { projects } from "./projects";
import { workspaces } from "./workspaces";

/*
 * Worker tables (`src/workers/`). Workers are not imported from Convex: they re-enroll against the
 * new server, so ids are UUIDv7. Challenges, presence heartbeats and task wake-ups live in Valkey.
 */

const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

/**
 * One enrolled machine identity of a workspace with the P-256 key it proves itself with. `active`
 * means not revoked, not online (presence is in Valkey). Revocation is a state change, never a
 * delete, so `identity_epoch` keeps moving forward and old tokens stay invalid; the workspace
 * cascades.
 *
 * Gateway access for the Worker's ACP agents is three columns here rather than a table: `off`,
 * `pending` (the Worker may mint a key) or `active` (`gateway_key_id` names its key), and whether
 * that key's requests are captured.
 */
export const workers = pgTable(
  "workers",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    status: text("status", { enum: ["active", "revoked"] }).notNull(),
    /** Revocation version carried in access tokens; bumped on revoke. */
    identityEpoch: integer("identity_epoch").notNull().default(1),
    /** Selector of the key below in token claims (never secret). */
    keyId: text("key_id").notNull(),
    /** Canonical public JWK (`{"kty":"EC","crv":"P-256",x,y}`). */
    publicKey: text("public_key").notNull(),
    /** RFC 7638 thumbprint of `public_key`; one key registers one Worker. */
    thumbprint: text("thumbprint").notNull(),
    /** Absolute Worker-local temp directory for chats without a Project folder, last reported. */
    tempDirectory: text("temp_directory"),
    gatewayAccess: text("gateway_access", { enum: ["off", "pending", "active"] })
      .notNull()
      .default("off"),
    gatewayTelemetry: text("gateway_telemetry", { enum: ["workspace", "off"] })
      .notNull()
      .default("workspace"),
    gatewayKeyId: text("gateway_key_id").references((): AnyPgColumn => apiKeys.id, {
      onDelete: "set null",
    }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    revokedAt: timestamptz("revoked_at"),
  },
  (table) => [
    index("workers_workspace_id_idx").on(table.workspaceId, table.createdAt),
    uniqueIndex("workers_key_id_key").on(table.keyId),
    uniqueIndex("workers_thumbprint_key").on(table.thumbprint),
    check("workers_status_check", sql`${table.status} in ('active', 'revoked')`),
    check(
      "workers_gateway_access_check",
      sql`${table.gatewayAccess} in ('off', 'pending', 'active')`,
    ),
    check(
      "workers_gateway_telemetry_check",
      sql`${table.gatewayTelemetry} in ('workspace', 'off')`,
    ),
  ],
);

export type WorkerRow = typeof workers.$inferSelect;

/**
 * A setup code: the SHA-256 of its one-time token (the token itself is never stored), the Worker
 * name, expiry and, once used, the Worker it produced and the retry request id that produced it.
 * Completed rows stay as receipts for key-bound recovery after a crash during setup; unused ones
 * are pruned after expiry.
 */
export const workerEnrollments = pgTable(
  "worker_enrollments",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    name: text("name").notNull(),
    expiresAt: timestamptz("expires_at").notNull(),
    revoked: boolean("revoked").notNull().default(false),
    workerId: text("worker_id").references(() => workers.id, { onDelete: "cascade" }),
    requestId: text("request_id"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("worker_enrollments_token_hash_key").on(table.tokenHash),
    index("worker_enrollments_workspace_id_idx").on(table.workspaceId),
    index("worker_enrollments_expires_at_idx")
      .on(table.expiresAt)
      .where(sql`${table.workerId} is null`),
    check(
      "worker_enrollments_completion_check",
      sql`(${table.workerId} is null) = (${table.requestId} is null)`,
    ),
  ],
);

/**
 * A Worker's current E2EE key set (docs/deprecated/E2EE/Keys.md "Workers"): public keys, the Worker's
 * self-signature and the pairing-secret MAC. One row per Worker; re-pairing replaces it and
 * revocation deletes it. Certified only while the newest roster lists this `key_id`.
 */
export const e2eeWorkerKeys = pgTable("e2ee_worker_keys", {
  workerId: text("worker_id")
    .primaryKey()
    .references(() => workers.id, { onDelete: "cascade" }),
  workspaceId: text("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  keyId: text("key_id").notNull(),
  suite: integer("suite").notNull(),
  encryptionPublicKey: bytea("encryption_public_key").notNull(),
  signingPublicKey: bytea("signing_public_key").notNull(),
  selfSignature: bytea("self_signature").notNull(),
  pairingMac: bytea("pairing_mac").notNull(),
  pairingId: text("pairing_id").notNull(),
  createdAt: timestamptz("created_at").notNull().defaultNow(),
});

/**
 * The owner's copy of one Worker pairing secret, sealed to the owner's own identity key. Bound to a
 * setup enrollment or an enrolled Worker; deleted once a roster certifies the Worker, with either
 * side, or after its retention.
 */
export const e2eeWorkerPairings = pgTable(
  "e2ee_worker_pairings",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    pairingId: text("pairing_id").notNull(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    workerId: text("worker_id").references(() => workers.id, { onDelete: "cascade" }),
    enrollmentId: text("enrollment_id").references(() => workerEnrollments.id, {
      onDelete: "cascade",
    }),
    sealedSecret: bytea("sealed_secret").notNull(),
    expiresAt: timestamptz("expires_at").notNull(),
  },
  (table) => [
    uniqueIndex("e2ee_worker_pairings_workspace_id_pairing_id_key").on(
      table.workspaceId,
      table.pairingId,
    ),
    index("e2ee_worker_pairings_expires_at_idx").on(table.expiresAt),
    check(
      "e2ee_worker_pairings_target_check",
      sql`${table.workerId} is not null or ${table.enrollmentId} is not null`,
    ),
  ],
);

/**
 * One sealed built-in tool stage for a Worker. The server stores and relays bytes: the request
 * sealed to the Worker's certified encryption key `key_id`, and the Worker's result sealed under
 * the request key. `request_id` is deterministic per chat call stage and unique per Worker, so a
 * stage is dispatched once; `revision` fences stale completions and `claim_id` the executing
 * process. Terminal rows are pruned five minutes after `terminal_at`; durable receipts live in
 * `worker_chat_calls`.
 */
export const workerTasks = pgTable(
  "worker_tasks",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    workerId: text("worker_id")
      .notNull()
      .references(() => workers.id, { onDelete: "cascade" }),
    requestId: text("request_id").notNull(),
    chatId: text("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    /** The user whose turn dispatched it; only they read the outcome. */
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    toolCallId: text("tool_call_id").notNull(),
    status: text("status", { enum: WORKER_TASK_STATUSES }).notNull().default("sent"),
    revision: integer("revision").notNull().default(0),
    attempt: integer("attempt").notNull().default(0),
    claimId: text("claim_id"),
    keyId: text("key_id").notNull(),
    encapsulated: bytea("encapsulated").notNull(),
    request: bytea("request").notNull(),
    sealedResult: bytea("sealed_result"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
    terminalAt: timestamptz("terminal_at"),
  },
  (table) => [
    uniqueIndex("worker_tasks_worker_id_request_id_key").on(table.workerId, table.requestId),
    // The Worker's open assignments, oldest first.
    index("worker_tasks_worker_id_status_idx").on(table.workerId, table.status, table.createdAt),
    index("worker_tasks_terminal_at_idx")
      .on(table.terminalAt)
      .where(sql`${table.terminalAt} is not null`),
    check(
      "worker_tasks_status_check",
      sql`${table.status} in ('sent', 'processing', 'failed', 'success')`,
    ),
  ],
);

/**
 * Durable per-call/stage receipts that outlive short-lived tasks: one tool call stays bound to its
 * Worker, directory and tool across stages, and a stage is dispatched once (a retry is reported as
 * already executed). The Worker seals `sealed_result` to the chat key epoch `receipt_epoch`; the
 * completion claim and revision acknowledge a delivery retried after the task was pruned.
 * `task_id` has no foreign key for that reason.
 */
export const workerChatCalls = pgTable(
  "worker_chat_calls",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    chatId: text("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    workerId: text("worker_id")
      .notNull()
      .references(() => workers.id, { onDelete: "cascade" }),
    directory: text("directory").notNull(),
    tool: text("tool", { enum: ["read", "edit", "create", "bash"] }).notNull(),
    toolCallId: text("tool_call_id").notNull(),
    stage: text("stage", { enum: WORKER_CHAT_STAGES }).notNull(),
    taskId: text("task_id").notNull(),
    receiptEpoch: integer("receipt_epoch"),
    sealedResult: bytea("sealed_result"),
    completionClaimId: text("completion_claim_id"),
    completionRevision: integer("completion_revision"),
  },
  (table) => [
    uniqueIndex("worker_chat_calls_chat_id_tool_call_id_stage_key").on(
      table.chatId,
      table.toolCallId,
      table.stage,
    ),
    uniqueIndex("worker_chat_calls_task_id_key").on(table.taskId),
  ],
);

/**
 * A Project's working directory on one Worker (owner-set), and which Worker new chats of the
 * Project preselect (`is_default`, at most one per Project). Both sides cascade.
 */
export const projectFolders = pgTable(
  "project_folders",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    workerId: text("worker_id")
      .notNull()
      .references(() => workers.id, { onDelete: "cascade" }),
    directory: text("directory").notNull(),
    isDefault: boolean("is_default").notNull().default(false),
  },
  (table) => [
    primaryKey({ name: "project_folders_pkey", columns: [table.projectId, table.workerId] }),
    index("project_folders_worker_id_idx").on(table.workerId),
    uniqueIndex("project_folders_one_default")
      .on(table.projectId)
      .where(sql`${table.isDefault}`),
  ],
);
