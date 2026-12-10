import {
  LOCAL_AI_COMMAND_KINDS,
  LOCAL_AI_COMMAND_STATUSES,
  LOCAL_AI_ENGINES,
  LOCAL_AI_ERROR_CODES,
  type LocalAiReport,
} from "contracts/local-ai/contract";
import type { LocalAiTuningProfile } from "contracts/local-ai/profiles";
import { sql } from "drizzle-orm";
import {
  bytea,
  check,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { user } from "platform/db/schema/auth";
import { workers } from "platform/db/schema/workers";
import { workspaces } from "platform/db/schema/workspaces";

/*
 * Local-AI tables (`src/workers/local-ai.ts`). Commands are owner-signed sealed payloads stored
 * until claimed (the payload is erased by the claim, exactly as ACP commands); the latest-state
 * row is the Worker's bounded report, advisory like presence; tuning profiles are owner-owned
 * desired configuration re-validated on the Worker before launch.
 */

const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

/**
 * Owner → Worker management intent: a sealed, owner-signed command with unsigned routing metadata
 * (`kind`, plus the optional display-only `engine` hint the server cannot read from the box).
 * `client_id` (the signed one) makes a double submission a no-op per Worker. The sealed payload
 * exists exactly while the command waits for its Worker.
 */
export const localAiCommands = pgTable(
  "local_ai_commands",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    workerId: text("worker_id")
      .notNull()
      .references(() => workers.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: LOCAL_AI_COMMAND_KINDS }).notNull(),
    /** Unsigned routing/display hint only; never an authorization input (the box is sealed). */
    engine: text("engine", { enum: LOCAL_AI_ENGINES }),
    clientId: text("client_id").notNull(),
    payload: bytea("payload"),
    signature: bytea("signature"),
    signerKeyId: text("signer_key_id").notNull(),
    status: text("status", { enum: LOCAL_AI_COMMAND_STATUSES }).notNull(),
    errorCode: text("error_code", { enum: LOCAL_AI_ERROR_CODES }),
    /** Bounded, redacted engine-output excerpt stored with the terminal receipt; pruned with the row. */
    errorDetail: jsonb("error_detail").$type<string[]>(),
    byUserId: text("by_user_id").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    claimedAt: timestamptz("claimed_at"),
    finishedAt: timestamptz("finished_at"),
  },
  (table) => [
    uniqueIndex("local_ai_commands_worker_id_client_id_key").on(table.workerId, table.clientId),
    index("local_ai_commands_worker_id_status_idx").on(
      table.workerId,
      table.status,
      table.createdAt,
    ),
    index("local_ai_commands_status_finished_at_idx").on(table.status, table.finishedAt),
    check(
      "local_ai_commands_kind_check",
      sql`${table.kind} in ('pull', 'load', 'unload', 'remove', 'start', 'stop', 'retune', 'configure', 'relocate', 'install', 'uninstall', 'set-sudo-credential', 'clear-sudo-credential', 'refresh', 'resolve', 'preflight')`,
    ),
    check(
      "local_ai_commands_engine_check",
      sql`${table.engine} is null or ${table.engine} in ('docker-model-runner', 'vllm-docker', 'ollama', 'hipfire', 'custom-image')`,
    ),
    check(
      "local_ai_commands_status_check",
      sql`${table.status} in ('pending', 'claimed', 'done', 'failed')`,
    ),
    check(
      "local_ai_commands_error_code_check",
      sql`${table.errorCode} is null or ${table.errorCode} in ('LOCAL_AI_UNSIGNED', 'LOCAL_AI_FORBIDDEN', 'LOCAL_AI_EXPIRED', 'LOCAL_AI_REPLAYED', 'LOCAL_AI_FAILED', 'LOCAL_AI_ENGINE_UNAVAILABLE', 'LOCAL_AI_UNSUPPORTED', 'LOCAL_AI_VARIANT_MISSING', 'LOCAL_AI_DOWNLOAD_FAILED', 'LOCAL_AI_DISK_FULL', 'LOCAL_AI_GATED', 'LOCAL_AI_SUDO_REQUIRED')`,
    ),
    // The sealed payload exists exactly while the command waits for its Worker.
    check(
      "local_ai_commands_payload_check",
      sql`(${table.payload} is null) = (${table.status} <> 'pending') and (${table.payload} is null) = (${table.signature} is null)`,
    ),
  ],
);

export type LocalAiCommandRow = typeof localAiCommands.$inferSelect;

/**
 * A Worker's latest bounded local-AI report, written only by that Worker. Advisory like presence:
 * the server presents it with `observedAt` and marks it stale once it ages, and it never
 * authorizes anything.
 */
export const localAiStates = pgTable(
  "local_ai_states",
  {
    workerId: text("worker_id")
      .primaryKey()
      .references(() => workers.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    report: jsonb("report").$type<LocalAiReport>().notNull(),
    observedAt: timestamptz("observed_at").notNull(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [index("local_ai_states_workspace_id_idx").on(table.workspaceId)],
);

export type LocalAiStateRow = typeof localAiStates.$inferSelect;

/**
 * Owner-owned desired tuning for one (Worker, engine, model). `model_id` is `''` for the
 * engine-level profile because Postgres treats `NULL`s as distinct in a unique index; readers
 * present `''` as "no model".
 */
export const localAiTuningProfiles = pgTable(
  "local_ai_tuning_profiles",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    workerId: text("worker_id")
      .notNull()
      .references(() => workers.id, { onDelete: "cascade" }),
    engine: text("engine", { enum: LOCAL_AI_ENGINES }).notNull(),
    modelId: text("model_id").notNull().default(""),
    profile: jsonb("profile").$type<LocalAiTuningProfile>().notNull(),
    updatedByUserId: text("updated_by_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("local_ai_tuning_profiles_worker_engine_model_key").on(
      table.workerId,
      table.engine,
      table.modelId,
    ),
    check(
      "local_ai_tuning_profiles_engine_check",
      sql`${table.engine} in ('docker-model-runner', 'vllm-docker', 'ollama', 'hipfire', 'custom-image')`,
    ),
  ],
);

export type LocalAiTuningProfileRow = typeof localAiTuningProfiles.$inferSelect;
