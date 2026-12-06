import type { AcpTurnModel, AcpTurnUsage } from "contracts/acp/contract";
import { ACP_STOP_REASONS } from "contracts/acp/contract";
import type { ProviderPricing } from "contracts/gateway/provider";
import type { StoredLocalUsageModel } from "contracts/usage/local";
import { sql } from "drizzle-orm";
import {
  boolean,
  doublePrecision,
  index,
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
 * Agent usage tables (`src/usage/`): ACP turn usage, model price matches and local CLI usage read
 * by ccusage on Workers. Metadata and token counts only, never content. Operational estimates,
 * not charges.
 */

const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

/** Price state of one turn or local row model; `cost` is USD, absent when unknown. */
export type AgentTurnPricing = {
  status: "pending" | "priced" | "unknown";
  /** Where the rates came from: a workspace provider or the models.dev catalogue. */
  source?: "workspace" | "models.dev";
  /** Provider slug (workspace) or models.dev provider id that supplied the rates. */
  provider?: string;
  /** Radium canonical model slug (`author/model`), which groups the turn with Gateway traffic. */
  slug?: string;
  /** Catalogue display name of the matched model. */
  modelName?: string;
  estimatedCost?: number;
  /** Agent-reported USD cost of the turn; used only when no estimate is possible. */
  reportedCost?: number;
  cost?: number;
};

/**
 * One finished ACP prompt turn's usage (metadata only, never content), reported by the bound
 * Worker with the turn-end patch and priced after it commits. One row per prompt command, so a
 * retried patch is a no-op.
 */
export const acpUsage = pgTable(
  "acp_usage",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    chatId: text("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    workerId: text("worker_id").notNull(),
    agentId: text("agent_id").notNull(),
    /** The claimed prompt command (no FK: commands are pruned minutes after they finish). */
    commandId: text("command_id").notNull(),
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
    startedAt: timestamptz("started_at").notNull(),
    endedAt: timestamptz("ended_at").notNull(),
    stopReason: text("stop_reason", { enum: ACP_STOP_REASONS }),
    model: jsonb("model").$type<AcpTurnModel>(),
    tokens: jsonb("tokens").$type<AcpTurnUsage>(),
    /** The turn's share of the agent's cumulative cost, in the agent's currency. */
    agentCost: jsonb("agent_cost").$type<{ amount: number; currency: string }>(),
    pricing: jsonb("pricing").$type<AgentTurnPricing>().notNull(),
    pricingStatus: text("pricing_status", { enum: ["pending", "priced", "unknown"] }).notNull(),
    cost: doublePrecision("cost"),
    /** Set while the turn waits for a models.dev lookup of `acp_model_prices.id`. */
    priceKey: text("price_key"),
  },
  (table) => [
    uniqueIndex("acp_usage_chat_id_command_id_key").on(table.chatId, table.commandId),
    index("acp_usage_workspace_id_ended_at_idx").on(table.workspaceId, table.endedAt),
    index("acp_usage_pending_idx")
      .on(table.priceKey)
      .where(sql`${table.pricingStatus} = 'pending'`),
  ],
);

export type AcpUsageRow = typeof acpUsage.$inferSelect;

/** A models.dev model matched to an agent model choice, with its per-token rates. */
export type ModelsDevMatch = {
  provider: string;
  modelId: string;
  name: string;
  slug: string;
  pricing: ProviderPricing;
};

/**
 * models.dev matches of a workspace's agent model choices, looked up once and refreshed weekly
 * (failed lookups daily) by `usage:resolve-prices`. `queued` rows await that job. `agent_key` is
 * the ACP agent id, or `local:<ccusage source>` for local CLI usage.
 */
export const acpModelPrices = pgTable(
  "acp_model_prices",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    agentKey: text("agent_key").notNull(),
    model: text("model").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    queued: boolean("queued").notNull(),
    checkedAt: timestamptz("checked_at"),
    match: jsonb("match").$type<ModelsDevMatch>(),
  },
  (table) => [
    uniqueIndex("acp_model_prices_workspace_id_agent_key_model_key").on(
      table.workspaceId,
      table.agentKey,
      table.model,
    ),
    index("acp_model_prices_queued_idx")
      .on(table.id)
      .where(sql`${table.queued}`),
  ],
);

export type AcpModelPriceRow = typeof acpModelPrices.$inferSelect;

/**
 * Coding-CLI usage read from a Worker machine's own logs by ccusage: one row per (agent, session,
 * UTC day), token counts and costs only (`contracts/usage/local`). `price_key` is set while a
 * model ccusage could not price waits for a models.dev lookup.
 */
export const localUsage = pgTable(
  "local_usage",
  {
    workerId: text("worker_id")
      .notNull()
      .references(() => workers.id, { onDelete: "cascade" }),
    agent: text("agent").notNull(),
    sessionId: text("session_id").notNull(),
    day: text("day").notNull(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    syncedAt: timestamptz("synced_at").notNull(),
    lastActivity: timestamptz("last_activity").notNull(),
    totalTokens: doublePrecision("total_tokens").notNull(),
    models: jsonb("models").$type<StoredLocalUsageModel[]>().notNull(),
    priceKey: text("price_key"),
  },
  (table) => [
    primaryKey({ columns: [table.workerId, table.sessionId, table.day, table.agent] }),
    index("local_usage_workspace_id_day_idx").on(table.workspaceId, table.day),
    index("local_usage_price_key_idx")
      .on(table.priceKey)
      .where(sql`${table.priceKey} is not null`),
  ],
);

export type LocalUsageRow = typeof localUsage.$inferSelect;

/** Each Worker's local usage cursor and last sync result. */
export const localUsageSyncs = pgTable(
  "local_usage_syncs",
  {
    workerId: text("worker_id")
      .primaryKey()
      .references(() => workers.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    syncedThrough: text("synced_through"),
    lastSyncAt: timestamptz("last_sync_at").notNull(),
    error: text("error"),
  },
  // The owner's sync status list reads one workspace's Workers.
  (table) => [index("local_usage_syncs_workspace_id_idx").on(table.workspaceId)],
);
