import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  boolean,
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { apiKeys } from "./gateway-keys";
import { projects } from "./projects";
import { workspaces } from "./workspaces";

/*
 * Worker identity and Project-folder tables. Workers imported from Convex keep their component
 * ids, key material and thumbprints (see the server importer); Workers enrolled fresh on this
 * server get UUIDv7 ids. Challenges, presence heartbeats and task wake-ups live in Valkey.
 *
 * Split from the agent-runtime package's fragment (`agent-runtime/db/schema/workers`, which owns
 * enrollments, Worker key sets/pairings and task/call receipts): this piece stays in the platform
 * because platform fragments FK into `workers` (`chats.worker_id`, `api_keys.worker_id`) and the
 * platform Projects router owns `project_folders` — moving it wholesale would make platform import
 * a domain package. The agent-runtime fragment imports `workers` from here, so the host
 * aggregation (`packages/server/src/db/schema/index.ts`) sees one definition and one migration
 * history, as with the gateway package's `api_keys` exception.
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
