import type { DiscoveredModel } from "contracts/gateway/discovery";
import type { PlaygroundGeneration } from "contracts/gateway/playground";
import type { CredentialBudget, AlertState, LimitEventKind, Meter } from "contracts/limits/meters";
import type { LimitSettings } from "contracts/limits/settings";
import type {
  ModelArchitecture,
  ModelDefaultParameters,
  ModelFeatures,
} from "contracts/gateway/models";
import type { ProviderPricing, ProviderSnapshot } from "contracts/gateway/provider";
import type { ProviderRouting } from "contracts/routing/settings";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";

import { user } from "platform/db/schema/auth";
import { chats } from "platform/db/schema/chats";
import { apiKeys } from "platform/db/schema/gateway-keys";
import { workspaces } from "platform/db/schema/workspaces";

export { apiKeys } from "platform/db/schema/gateway-keys";
export type { ApiKeyRow } from "platform/db/schema/gateway-keys";

export const playgroundHistory = pgTable(
  "playground_history",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    entries: jsonb("entries").$type<PlaygroundGeneration[]>().notNull(),
  },
  (table) => [unique().on(table.workspaceId, table.userId)],
);

/*
 * Gateway tables (the gateway package's gateway and limits code). Routing state (cursors, session affinity,
 * cooldowns) and subscription rate-limit buckets are Valkey keys with TTLs, not tables; ChatGPT
 * subscription sessions are Secret Store rows. The Convex global `providers` catalogue is not
 * carried: it only served pre-workspace fallback, and every workspace provider has its own
 * snapshot after the Convex ownership backfill.
 */

/** Model authors (OpenAI, Anthropic, …), global and created on demand by model imports. */
export const authors = pgTable("authors", {
  id: text("id").primaryKey(),
  slug: text("slug").notNull().unique("authors_slug_key"),
  name: text("name").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
});

/**
 * Global model identity, shared by every workspace and keyed by `slug` (the id clients route by).
 * Rows are only inserted, never replaced, by workspace imports: one owner cannot rewrite another
 * workspace's model metadata. Pricing and availability live in each workspace provider snapshot.
 */
export const models = pgTable(
  "models",
  {
    id: text("id").primaryKey(),
    slug: text("slug").notNull().unique("models_slug_key"),
    name: text("name").notNull(),
    // Authors are never deleted; a model keeps its author.
    authorId: text("author_id")
      .notNull()
      .references(() => authors.id, { onDelete: "restrict" }),
    launchDate: timestamp("launch_date", { withTimezone: true, mode: "date" }).notNull(),
    type: text("type").$type<"chat" | "embedding" | "decisions" | "image-generation">().notNull(),
    description: text("description").notNull(),
    warning: text("warning"),
    /** Link to published weights. */
    modelWeights: text("model_weights"),
    reasoning: boolean("reasoning").notNull(),
    features: jsonb("features").$type<ModelFeatures>().notNull(),
    architecture: jsonb("architecture").$type<ModelArchitecture>().notNull(),
    defaultParameters: jsonb("default_parameters").$type<ModelDefaultParameters>(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    check(
      "models_type_check",
      sql`${table.type} in ('chat', 'embedding', 'decisions', 'image-generation')`,
    ),
  ],
);

/**
 * A provider configured in one workspace (Convex `workspace_configurations`): the owner's snapshot
 * of endpoint, adapter and offered models, plus routing overrides. `deleted_at` is a tombstone set
 * by removal (credentials are deleted with it); a tombstoned provider is invisible and never
 * routed until the owner imports it again. Convex `active` always mirrored `enabled` and is merged.
 */
export const workspaceProviders = pgTable(
  "workspace_providers",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    slug: text("slug").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    snapshot: jsonb("snapshot").$type<ProviderSnapshot>().notNull(),
    /** Owner routing overrides; `null` means `DEFAULT_PROVIDER_ROUTING`. */
    routing: jsonb("routing").$type<ProviderRouting>(),
    deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    // Target of the credentials' composite foreign key; also the per-workspace lookup.
    unique("workspace_providers_workspace_id_slug_key").on(table.workspaceId, table.slug),
    check(
      "workspace_providers_snapshot_slug_check",
      sql`${table.snapshot}->>'slug' = ${table.slug}`,
    ),
  ],
);

/**
 * One credential (API key set or OAuth account) in a workspace provider's pool. Values are a JSON
 * object in Secret Store (`workspace:{ws}:provider:{slug}`, name `secret_name`); this row keeps only
 * masked previews and routing placement. Imported pre-pool rows keep the provider slug as
 * `secret_name`; new rows use their own id.
 */
export const workspaceCredentials = pgTable(
  "workspace_credentials",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    provider: text("provider").notNull(),
    /** Masked value per credential variable; never the secret itself. */
    preview: jsonb("preview").$type<Record<string, string>>().notNull(),
    /** Owner-chosen name; `null` means a name derived from the preview. */
    label: text("label"),
    /** Disabled credentials are kept but never routed. */
    enabled: boolean("enabled").notNull().default(true),
    secretName: text("secret_name").notNull(),
    /**
     * Upstream account identity reported by an OAuth flow (ChatGPT account id), to recognise
     * reconnects of the same account; not a secret.
     */
    account: text("account"),
    /** Tier inside the provider: higher is tried first. */
    priority: integer("priority").notNull().default(0),
    /** Share inside the provider for `weighted-round-robin`; 0 excludes it. */
    weight: integer("weight").notNull().default(1),
    /** Owner budget metered from Radium's own completions; `null` means none. */
    budget: jsonb("budget").$type<CredentialBudget>(),
    /** Masked preview of the adapter-declared limit key (OpenRouter management key). */
    limitKeyPreview: text("limit_key_preview"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    // Removing (or tombstoning through the owner's procedure) a provider drops its pool; deleting
    // the workspace cascades through `workspace_providers`.
    foreignKey({
      name: "workspace_credentials_provider_fkey",
      columns: [table.workspaceId, table.provider],
      foreignColumns: [workspaceProviders.workspaceId, workspaceProviders.slug],
    }).onDelete("cascade"),
    // Pool reads in creation order (fill-first ties, listing).
    index("workspace_credentials_pool_idx").on(table.workspaceId, table.provider, table.createdAt),
  ],
);

/**
 * Usage-limit snapshot of one pooled credential: meters from response headers, error bodies,
 * polls and its metered budget; poll scheduling; and the alert state behind `limit_events`.
 * Removed with the credential.
 */
export const credentialLimits = pgTable(
  "credential_limits",
  {
    credentialId: text("credential_id")
      .primaryKey()
      .references(() => workspaceCredentials.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    meters: jsonb("meters").$type<Meter[]>().notNull().default([]),
    /** Upstream plan, e.g. ChatGPT `plan_type`. */
    plan: text("plan"),
    /** Last write of the snapshot; drives write throttling. */
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull(),
    /** Last meters from real traffic (headers or error bodies); fresh data defers polls. */
    passiveAt: timestamp("passive_at", { withTimezone: true, mode: "date" }),
    /** Last successful poll. */
    polledAt: timestamp("polled_at", { withTimezone: true, mode: "date" }),
    /** Last poll attempt (scheduled or owner refresh). */
    pollAttemptAt: timestamp("poll_attempt_at", { withTimezone: true, mode: "date" }),
    /** Next scheduled poll; `null` when the provider has no pollable adapter. */
    nextPollAt: timestamp("next_poll_at", { withTimezone: true, mode: "date" }),
    pollError: jsonb("poll_error").$type<{ message: string; status?: number; at: number }>(),
    /** Consecutive failed polls; drives backoff and one `poll_failed` per streak. */
    pollFailures: integer("poll_failures").notNull().default(0),
    /** Highest alert fired per meter since it last re-armed. */
    alerts: jsonb("alerts").$type<AlertState[]>().notNull().default([]),
    /** Set when `credential_expired` fired; cleared (with `credential_restored`) by a success. */
    expiredAt: timestamp("expired_at", { withTimezone: true, mode: "date" }),
    /** Budget period end; the poll task recomputes the budget meter once it passes. */
    budgetResetsAt: timestamp("budget_resets_at", { withTimezone: true, mode: "date" }),
    /** A budget recompute is pending; coalesces completions. */
    budgetPendingAt: timestamp("budget_pending_at", { withTimezone: true, mode: "date" }),
  },
  (table) => [
    index("credential_limits_workspace_id_idx").on(table.workspaceId),
    index("credential_limits_next_poll_at_idx")
      .on(table.nextPollAt)
      .where(sql`${table.nextPollAt} is not null`),
    index("credential_limits_budget_resets_at_idx")
      .on(table.budgetResetsAt)
      .where(sql`${table.budgetResetsAt} is not null`),
  ],
);

/**
 * Usage-limit and credential-health events with their complete payload (meter before and after,
 * the credential's snapshot, provider and credential names) for later delivery channels. Names are
 * captured so events outlive their credential (`credential_id` is then `null`). Kept 30 days.
 */
export const limitEvents = pgTable(
  "limit_events",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    kind: text("kind").$type<LimitEventKind>().notNull(),
    provider: text("provider").notNull(),
    providerName: text("provider_name").notNull(),
    credentialId: text("credential_id").references(() => workspaceCredentials.id, {
      onDelete: "set null",
    }),
    credentialName: text("credential_name").notNull(),
    meter: jsonb("meter").$type<Meter>(),
    previous: jsonb("previous").$type<Meter>(),
    /** Percent points, or USD for balance meters. */
    threshold: doublePrecision("threshold"),
    /** Upstream HTTP status for credential and poll events. */
    status: integer("status"),
    message: text("message").notNull(),
    snapshot: jsonb("snapshot").$type<{ meters: Meter[]; plan?: string }>().notNull(),
    settings: jsonb("settings").$type<LimitSettings>().notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true, mode: "date" }).notNull(),
  },
  (table) => [
    index("limit_events_workspace_id_occurred_at_idx").on(table.workspaceId, table.occurredAt),
    index("limit_events_occurred_at_idx").on(table.occurredAt),
    check(
      "limit_events_kind_check",
      sql`${table.kind} in ('limit_low', 'limit_critical', 'limit_exhausted', 'limit_reset', 'credential_expired', 'credential_restored', 'poll_failed')`,
    ),
  ],
);

/**
 * One BYOK completion served through the Gateway (direct API or Chatroom): who asked, which
 * provider credential served which model, token usage and the operational cost estimate. Usage
 * numbers are columns because activity reads and budgets aggregate them.
 */
export const chatCompletions = pgTable(
  "chat_completions",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** Gateway key of a direct call; keys are revoked, not deleted, so this normally survives. */
    apiKeyId: text("api_key_id").references(() => apiKeys.id, { onDelete: "set null" }),
    /** Chatroom chat that generated it; usage outlives the chat (activity and budgets). */
    chatId: text("chat_id").references(() => chats.id, { onDelete: "set null" }),
    /** Chat member who sent the turn (set with `chat_id`). */
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
    /** Direct calls only: the client's own session id, joining calls of one agent session. */
    clientSession: text("client_session"),
    provider: text("provider").notNull(),
    /** Credential that served it; `null` once the credential is removed. */
    credentialId: text("credential_id").references(() => workspaceCredentials.id, {
      onDelete: "set null",
    }),
    // Models are global and never deleted.
    modelId: text("model_id")
      .notNull()
      .references(() => models.id, { onDelete: "restrict" }),
    streamed: boolean("streamed").notNull(),
    canceled: boolean("canceled").notNull(),
    requestedServiceTier: text("requested_service_tier"),
    inferenceMode: text("inference_mode"),
    quoteSource: text("quote_source"),
    /** Pricing captured at dispatch. */
    quote: jsonb("quote").$type<ProviderPricing>(),
    genId: text("gen_id").notNull(),
    providerGenId: text("provider_gen_id").notNull(),
    /** Operation kind: completions, embeddings, or decisions evaluations; distinguishes usage rows. */
    kind: text("kind")
      .$type<"completion" | "embedding" | "decisions">()
      .notNull()
      .default("completion"),
    promptTokens: integer("prompt_tokens").notNull(),
    completionTokens: integer("completion_tokens").notNull(),
    reasoningTokens: integer("reasoning_tokens"),
    cachedTokens: integer("cached_tokens"),
    writtenCacheTokens: integer("written_cache_tokens"),
    writtenCacheTokens1h: integer("written_cache_tokens_1h"),
    /** Time to first token, ms. */
    ttftMs: doublePrecision("ttft_ms").notNull(),
    /** Generation time, ms. */
    genTimeMs: doublePrecision("gen_time_ms").notNull(),
    finishReason: text("finish_reason").notNull(),
    servedServiceTier: text("served_service_tier"),
    /** Quote that applied to the served tier; `null` when unknown. */
    servedQuote: jsonb("served_quote").$type<ProviderPricing>(),
    /** USD estimate buckets; `null` when a consumed bucket had no published rate. */
    promptCost: doublePrecision("prompt_cost"),
    completionCost: doublePrecision("completion_cost"),
    cacheReadCost: doublePrecision("cache_read_cost"),
    cacheWriteCost: doublePrecision("cache_write_cost"),
    cacheWrite1hCost: doublePrecision("cache_write_1h_cost"),
    estimatedCost: doublePrecision("estimated_cost"),
    /** Cost the upstream reported (OpenRouter `usage.cost`). */
    reportedCost: doublePrecision("reported_cost"),
    upstreamInferenceCost: doublePrecision("upstream_inference_cost"),
    /** `reported_cost`, else `estimated_cost`. */
    cost: doublePrecision("cost"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    index("chat_completions_workspace_id_created_at_idx").on(table.workspaceId, table.createdAt),
    // Budget meters sum one credential's completions inside the budget period.
    index("chat_completions_credential_id_created_at_idx").on(table.credentialId, table.createdAt),
    index("chat_completions_chat_id_idx")
      .on(table.chatId)
      .where(sql`${table.chatId} is not null`),
    index("chat_completions_client_session_idx")
      .on(table.workspaceId, table.clientSession)
      .where(sql`${table.clientSession} is not null`),
    check(
      "chat_completions_kind_check",
      sql`${table.kind} in ('completion', 'embedding', 'decisions')`,
    ),
  ],
);

export type WorkspaceProviderRow = typeof workspaceProviders.$inferSelect;
export type WorkspaceCredentialRow = typeof workspaceCredentials.$inferSelect;

/** Explicit workspace registrations persist independently of provider offers. */
export const workspaceModels = pgTable(
  "workspace_models",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    modelSlug: text("model_slug")
      .notNull()
      .references(() => models.slug),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.modelSlug] })],
);

/** Last complete native listing and independent retry/owner state. */
export const providerModelSync = pgTable(
  "provider_model_sync",
  {
    workspaceId: text("workspace_id").notNull(),
    slug: text("slug").notNull(),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    nextSyncAt: timestamp("next_sync_at", { withTimezone: true }).notNull().defaultNow(),
    lastError: jsonb("last_error").$type<{ message: string; status?: number; at: number }>(),
    failures: integer("failures").notNull().default(0),
    assigned: integer("assigned").notNull().default(0),
    suppressedIds: jsonb("suppressed_ids").$type<string[]>().notNull().default([]),
    lastListing: jsonb("last_listing").$type<DiscoveredModel[]>().notNull().default([]),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.slug] }),
    foreignKey({
      columns: [t.workspaceId, t.slug],
      foreignColumns: [workspaceProviders.workspaceId, workspaceProviders.slug],
    }).onDelete("cascade"),
    index("provider_model_sync_due").on(t.nextSyncAt),
  ],
);
