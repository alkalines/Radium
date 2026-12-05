import { sql } from "drizzle-orm";
import { check, index, pgTable, text, timestamp } from "drizzle-orm/pg-core";

import { workers } from "./workers";
import { workspaces } from "./workspaces";

/*
 * Gateway API keys, kept in the platform fragment (split from the gateway package's schema)
 * because the workers fragment's `gateway_key_id` foreign key points at this table: moving
 * `api_keys` into `packages/gateway` would make platform import a domain package (the gateway
 * fragment points back at `workers`). The gateway fragment imports and re-exports this table,
 * so host aggregation (`packages/server/src/db/schema/index.ts`) sees one definition and one
 * migration history. Revisit when the workers extraction moves the workers fragment.
 */

/**
 * Gateway API keys: workspace-scoped bearer keys, stored as the SHA-512 hex of the key (kept from
 * Convex so imported keys keep working) and a masked preview. Revocation is a timestamp, never a
 * delete, so usage rows keep their attribution.
 */
export const apiKeys = pgTable(
  "api_keys",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    hash: text("hash").notNull().unique("api_keys_hash_key"),
    /** Masked display value (`rad-sk-…aB12`). */
    preview: text("preview"),
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "date" }),
    /** Worker whose Gateway access this key is; revoking the Worker revokes the key first. */
    workerId: text("worker_id").references(() => workers.id, { onDelete: "set null" }),
    /** `off` excludes this key's requests from Gateway capture. */
    telemetry: text("telemetry").$type<"workspace" | "off">().notNull().default("workspace"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    index("api_keys_workspace_id_idx").on(table.workspaceId, table.createdAt),
    check("api_keys_telemetry_check", sql`${table.telemetry} in ('workspace', 'off')`),
  ],
);

export type ApiKeyRow = typeof apiKeys.$inferSelect;
