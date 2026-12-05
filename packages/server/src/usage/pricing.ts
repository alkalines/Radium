import type { AcpTurnModel } from "contracts/acp/contract";
import { fetchModelsDev, type ModelsDevApi } from "contracts/gateway/models-dev";
import type { ProviderModel } from "contracts/gateway/provider";
import { estimateCompletionCost } from "contracts/gateway/usage";
import { LOCAL_USAGE_ROWS_PER_REPORT, type StoredLocalUsageModel } from "contracts/usage/local";
import { and, asc, eq, exists, gt, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import { newId } from "platform/db/id";
import { workspaceProviders } from "platform/db/schema/gateway";
import {
  type AcpModelPriceRow,
  acpModelPrices,
  acpUsage,
  type AcpUsageRow,
  type AgentTurnPricing,
  localUsage,
  type LocalUsageRow,
} from "platform/db/schema/usage";
import { enqueue, type Transaction, wakeJobRunners } from "platform/jobs/enqueue";
import { defineJob } from "platform/jobs/registry";
import { getPorts } from "platform/ports";
import type { Database } from "platform/ports/types";
import {
  matchModelsDev,
  type ModelQuote,
  normalizeAcpUsage,
  workspaceQuote,
  type WorkspaceProviderModels,
} from "./models";

/** A matched models.dev price is refreshed weekly; a failed or empty lookup is retried daily. */
const MATCH_REFRESH_MS = 7 * 24 * 60 * 60 * 1000;
const NO_MATCH_RETRY_MS = 24 * 60 * 60 * 1000;
const MODELS_DEV_TIMEOUT_MS = 20_000;
const RESOLVE_BATCH = 100;
const REPRICE_BATCH = 100;

/** Job pricing recorded turns and local rows; enqueued by their writers in the same transaction. */
export const PRICE_USAGE_JOB = "usage:price";
/** Job looking up queued model choices on models.dev, then releasing the usage waiting on them. */
export const RESOLVE_PRICES_JOB = "usage:resolve-prices";

/** `usage:price` payload: turn ids and `local_usage` primary keys, as their writers enqueue them. */
export const priceUsagePayloadSchema = z.object({
  turns: z.array(z.string()).max(REPRICE_BATCH).default([]),
  local: z
    .array(
      z.object({ workerId: z.string(), sessionId: z.string(), day: z.string(), agent: z.string() }),
    )
    .max(LOCAL_USAGE_ROWS_PER_REPORT)
    .default([]),
});
export type PriceUsagePayload = z.input<typeof priceUsagePayloadSchema>;

/** Rates found for one agent model choice, and where they came from. */
type ResolvedQuote = ModelQuote & {
  source: NonNullable<AgentTurnPricing["source"]>;
  modelName?: string;
};

/**
 * Rates for agent model choices within one transaction, cached per workspace and model. Workspace
 * provider rates win (the owner's configured Radium models); a model Radium does not define uses
 * its cached models.dev match. A model never looked up yet queues one lookup and resolves as
 * `pending` with the `acp_model_prices` id its usage waits under; matches refresh in the
 * background. `agentKey` is the ACP agent id, or `local:<ccusage source>` for local CLI rows.
 */
function quoteResolver(tx: Transaction) {
  const providers = new Map<string, WorkspaceProviderModels>();
  const prices = new Map<string, AcpModelPriceRow>();
  const now = Date.now();
  let queuedLookup = false;

  async function workspaceProviderModels(workspaceId: string) {
    let models = providers.get(workspaceId);
    if (!models) {
      models = await tx
        .select({
          slug: workspaceProviders.slug,
          models: sql<ProviderModel[]>`${workspaceProviders.snapshot}->'models'`,
        })
        .from(workspaceProviders)
        .where(
          and(
            eq(workspaceProviders.workspaceId, workspaceId),
            eq(workspaceProviders.enabled, true),
            isNull(workspaceProviders.deletedAt),
          ),
        )
        .orderBy(asc(workspaceProviders.createdAt), asc(workspaceProviders.id));
      providers.set(workspaceId, models);
    }
    return models;
  }

  async function priceRow(workspaceId: string, agentKey: string, model: AcpTurnModel) {
    const where = and(
      eq(acpModelPrices.workspaceId, workspaceId),
      eq(acpModelPrices.agentKey, agentKey),
      eq(acpModelPrices.model, model.id),
    );
    const [existing] = await tx.select().from(acpModelPrices).where(where).limit(1);
    if (existing) return existing;

    const [inserted] = await tx
      .insert(acpModelPrices)
      .values({
        id: newId(),
        workspaceId,
        agentKey,
        model: model.id,
        name: model.name,
        description: model.description || null,
        queued: true,
      })
      .onConflictDoNothing()
      .returning();
    if (inserted) return inserted;
    // Another transaction inserted the same choice since the read above.
    const [raced] = await tx.select().from(acpModelPrices).where(where).limit(1);
    return raced!;
  }

  async function resolve(
    workspaceId: string,
    agentKey: string,
    model: AcpTurnModel,
  ): Promise<ResolvedQuote | { pending: string } | undefined> {
    const cacheKey = `${workspaceId}\0${agentKey}\0${model.id}`;
    let price = prices.get(cacheKey) ?? (await priceRow(workspaceId, agentKey, model));

    // A choice whose name or description changed (a `default` alias now pointing elsewhere)
    // drops its match, so neither the routing hint nor the price below comes from the old model,
    // and is looked up again.
    if (price.name !== model.name || (price.description ?? "") !== (model.description ?? "")) {
      const refreshed = {
        name: model.name,
        description: model.description || null,
        match: null,
        checkedAt: null,
        queued: true,
      };
      await tx.update(acpModelPrices).set(refreshed).where(eq(acpModelPrices.id, price.id));
      price = { ...price, ...refreshed };
    }

    const configured = workspaceQuote(
      await workspaceProviderModels(workspaceId),
      model,
      agentKey,
      price.match?.slug,
    );

    // A model Radium does not price is looked up on models.dev once, then refreshed in the
    // background; only its first lookup holds usage back.
    const retryAfter = price.match ? MATCH_REFRESH_MS : NO_MATCH_RETRY_MS;
    if (
      !configured &&
      !price.queued &&
      price.checkedAt &&
      now - price.checkedAt.getTime() > retryAfter
    ) {
      await tx.update(acpModelPrices).set({ queued: true }).where(eq(acpModelPrices.id, price.id));
      price = { ...price, queued: true };
    }
    prices.set(cacheKey, price);
    // Every sighting of a queued choice requests its lookup: the dedupe key keeps it to one
    // queued job, and a lookup job that gave up is replaced.
    if (price.queued) queuedLookup = true;

    if (configured) return { ...configured, source: "workspace", modelName: price.match?.name };
    if (price.match) return { ...price.match, source: "models.dev", modelName: price.match.name };
    if (!price.checkedAt) return { pending: price.id };
    return undefined;
  }

  /** Enqueues the models.dev lookup when a choice was queued; `true` when the caller should wake runners. */
  async function flush() {
    if (!queuedLookup) return false;
    await enqueue(tx, { type: RESOLVE_PRICES_JOB, payload: {}, dedupeKey: RESOLVE_PRICES_JOB });
    return true;
  }

  return { resolve, flush };
}

/**
 * Price pending turns and fill in the costs ccusage could not price in local rows, then write
 * both back with one statement each. Call with the rows locked (`for update`) so a concurrent
 * report does not lose its models to this write.
 *
 * Turns: the list-price estimate wins over the cost the agent reports, since subscription and
 * subsidized plans report 0 or a discounted figure while owners compare harnesses at API rates.
 * A USD agent cost fills in only when no estimate is possible; other currencies are kept but
 * never converted.
 *
 * Local rows: the same rates, keyed by `local:<source>`. ccusage drops the provider from model
 * ids, so the source is tried as the routing provider first (`opencode/glm-5.3-flash-free` is an
 * OpenCode Zen model on models.dev). ccusage's own costs are never replaced.
 *
 * @returns whether a models.dev lookup was enqueued (wake the runners after commit).
 */
async function priceRows(
  tx: Transaction,
  turns: AcpUsageRow[],
  rows: LocalUsageRow[],
): Promise<boolean> {
  const resolver = quoteResolver(tx);

  const turnUpdates: Array<{ id: string; pricing: AgentTurnPricing; price_key: string | null }> =
    [];
  for (const turn of turns) {
    const resolved = turn.model
      ? await resolver.resolve(turn.workspaceId, turn.agentId, turn.model)
      : undefined;
    if (resolved && "pending" in resolved) {
      turnUpdates.push({ id: turn.id, pricing: turn.pricing, price_key: resolved.pending });
      continue;
    }

    const reportedCost =
      turn.agentCost?.currency.toUpperCase() === "USD" ? turn.agentCost.amount : undefined;
    const estimatedCost =
      turn.tokens && resolved
        ? estimateCompletionCost(normalizeAcpUsage(turn.tokens), resolved.pricing).estimatedCost
        : undefined;
    const cost = estimatedCost ?? reportedCost;
    turnUpdates.push({
      id: turn.id,
      price_key: null,
      pricing: {
        status: cost === undefined ? "unknown" : "priced",
        ...(resolved
          ? { source: resolved.source, provider: resolved.provider, slug: resolved.slug }
          : {}),
        ...(resolved?.modelName ? { modelName: resolved.modelName } : {}),
        ...(estimatedCost !== undefined ? { estimatedCost } : {}),
        ...(reportedCost !== undefined ? { reportedCost } : {}),
        ...(cost !== undefined ? { cost } : {}),
      },
    });
  }

  const localUpdates: Array<{
    worker_id: string;
    session_id: string;
    day: string;
    agent: string;
    models: StoredLocalUsageModel[];
    price_key: string | null;
  }> = [];
  for (const row of rows) {
    let priceKey: string | null = null;
    const models: StoredLocalUsageModel[] = [];
    for (const usage of row.models) {
      if (usage.cost !== undefined) {
        models.push(usage);
        continue;
      }
      const resolved = await resolver.resolve(row.workspaceId, `local:${row.agent}`, {
        id: `${row.agent}/${usage.model}`,
        name: usage.model,
      });
      if (resolved && "pending" in resolved) {
        priceKey = resolved.pending;
        models.push(usage);
        continue;
      }
      const estimatedCost = resolved
        ? estimateCompletionCost(
            {
              prompt_tokens: usage.inputTokens + usage.cacheReadTokens + usage.cacheCreationTokens,
              completion_tokens: usage.outputTokens,
              completion_tokens_details: {},
              prompt_tokens_details: {
                cached_tokens: usage.cacheReadTokens,
                written_cache_tokens: usage.cacheCreationTokens,
              },
            },
            resolved.pricing,
          ).estimatedCost
        : undefined;
      models.push(estimatedCost === undefined ? usage : { ...usage, estimatedCost });
    }
    localUpdates.push({
      worker_id: row.workerId,
      session_id: row.sessionId,
      day: row.day,
      agent: row.agent,
      models,
      price_key: priceKey,
    });
  }

  // Row sets travel as one JSON text parameter: `::jsonb` alone would make Bun SQL send the
  // string as a jsonb string scalar, so it is cast through `text`.
  if (turnUpdates.length > 0) {
    await tx.execute(sql`
      update acp_usage as u
      set pricing = r.pricing,
        pricing_status = r.pricing->>'status',
        cost = (r.pricing->>'cost')::float8,
        price_key = r.price_key
      from jsonb_to_recordset(${JSON.stringify(turnUpdates)}::text::jsonb)
        as r(id text, pricing jsonb, price_key text)
      where u.id = r.id
    `);
  }
  if (localUpdates.length > 0) {
    await tx.execute(sql`
      update local_usage as l
      set models = r.models, price_key = r.price_key
      from jsonb_to_recordset(${JSON.stringify(localUpdates)}::text::jsonb)
        as r(worker_id text, session_id text, day text, agent text, models jsonb, price_key text)
      where l.worker_id = r.worker_id and l.session_id = r.session_id
        and l.day = r.day and l.agent = r.agent
    `);
  }

  return resolver.flush();
}

/**
 * Price the given turns (still pending) and local rows, as `usage:price` does. Rows that no
 * longer exist or were priced meanwhile are skipped, so a retried job is harmless.
 *
 * @returns whether a models.dev lookup was enqueued (wake the runners).
 */
export async function priceUsage(db: Database, input: PriceUsagePayload): Promise<boolean> {
  const turnIds = input.turns ?? [];
  const localKeys = input.local ?? [];

  return db.transaction(async (tx) => {
    const turns =
      turnIds.length > 0
        ? await tx
            .select()
            .from(acpUsage)
            .where(and(inArray(acpUsage.id, turnIds), eq(acpUsage.pricingStatus, "pending")))
            .for("update")
        : [];
    const keys = localKeys.map((key) => ({
      worker_id: key.workerId,
      session_id: key.sessionId,
      day: key.day,
      agent: key.agent,
    }));
    const rows =
      keys.length > 0
        ? await tx
            .select()
            .from(localUsage)
            .where(
              sql`(${localUsage.workerId}, ${localUsage.sessionId}, ${localUsage.day}, ${localUsage.agent}) in (
                select worker_id, session_id, day, agent from jsonb_to_recordset(${JSON.stringify(keys)}::text::jsonb)
                  as k(worker_id text, session_id text, day text, agent text)
              )`,
            )
            .for("update")
        : [];
    if (turns.length === 0 && rows.length === 0) return false;
    return priceRows(tx, turns, rows);
  });
}

/**
 * Price the usage waiting for a lookup that has completed (its `acp_model_prices` row has
 * `checked_at`), in bounded batches. Pricing either clears a row's `price_key` or moves it to a
 * lookup that is still pending, so every batch shrinks the set and the loop ends. Selecting by
 * completed lookups rather than by the ids just stored also releases rows a crashed run left.
 */
async function repriceReleased(db: Database): Promise<boolean> {
  let enqueued = false;

  for (;;) {
    const result = await db.transaction(async (tx) => {
      const checked = (priceKey: typeof acpUsage.priceKey | typeof localUsage.priceKey) =>
        exists(
          tx
            .select({ one: sql`1` })
            .from(acpModelPrices)
            .where(and(eq(acpModelPrices.id, priceKey), isNotNull(acpModelPrices.checkedAt))),
        );
      const turns = await tx
        .select()
        .from(acpUsage)
        .where(
          and(
            eq(acpUsage.pricingStatus, "pending"),
            isNotNull(acpUsage.priceKey),
            checked(acpUsage.priceKey),
          ),
        )
        .limit(REPRICE_BATCH)
        .for("update", { skipLocked: true });
      const rows = await tx
        .select()
        .from(localUsage)
        .where(and(isNotNull(localUsage.priceKey), checked(localUsage.priceKey)))
        .limit(REPRICE_BATCH)
        .for("update", { skipLocked: true });

      const queued = turns.length + rows.length > 0 && (await priceRows(tx, turns, rows));
      return { queued, full: turns.length === REPRICE_BATCH || rows.length === REPRICE_BATCH };
    });

    enqueued ||= result.queued;
    if (!result.full) return enqueued;
  }
}

/**
 * Fetch the models.dev catalogue once for every queued model choice, store the matches and
 * release the turns and local rows that waited for them. A failed fetch keeps the previous match
 * (stale rates beat none) and still marks the lookup done, so waiting usage is priced as well as
 * it can be now; the choice is looked up again after the no-match retry interval.
 * `fetchCatalogue` gets a 20 s timeout signal; tests pass a fixed catalogue.
 *
 * Idempotent: a concurrent or retried run finds the queue empty or stores the same matches. A
 * stored result applies only while the row still has the name it was matched on.
 *
 * @returns whether a further lookup was enqueued (wake the runners).
 */
export async function resolveModelPrices(
  db: Database,
  fetchCatalogue: (signal: AbortSignal) => Promise<ModelsDevApi>,
): Promise<boolean> {
  const [anyQueued] = await db
    .select({ id: acpModelPrices.id })
    .from(acpModelPrices)
    .where(eq(acpModelPrices.queued, true))
    .limit(1);

  if (anyQueued) {
    let api: ModelsDevApi | null = null;
    try {
      api = await fetchCatalogue(AbortSignal.timeout(MODELS_DEV_TIMEOUT_MS));
    } catch (error) {
      console.warn("[usage] models.dev unavailable", error);
    }

    // Keyset over ids: rows queued again during the run wait for the next job.
    let cursor = "";
    for (;;) {
      const rows = await db
        .select({
          id: acpModelPrices.id,
          agentKey: acpModelPrices.agentKey,
          model: acpModelPrices.model,
          name: acpModelPrices.name,
          description: acpModelPrices.description,
        })
        .from(acpModelPrices)
        .where(and(eq(acpModelPrices.queued, true), gt(acpModelPrices.id, cursor)))
        .orderBy(asc(acpModelPrices.id))
        .limit(RESOLVE_BATCH);
      if (rows.length === 0) break;
      cursor = rows.at(-1)!.id;

      const results = rows.map((row) => ({
        id: row.id,
        name: row.name,
        description: row.description ?? "",
        match: api
          ? matchModelsDev(
              api,
              { id: row.model, name: row.name, description: row.description ?? undefined },
              row.agentKey,
            )
          : null,
      }));
      await db.execute(sql`
        update acp_model_prices as p
        set queued = false,
          checked_at = now(),
          match = case when ${api !== null} then r.match else p.match end
        from jsonb_to_recordset(${JSON.stringify(results)}::text::jsonb)
          as r(id text, name text, description text, match jsonb)
        where p.id = r.id and p.queued
          and p.name = r.name and coalesce(p.description, '') = r.description
      `);
      if (rows.length < RESOLVE_BATCH) break;
    }
  }

  return repriceReleased(db);
}

defineJob(PRICE_USAGE_JOB, priceUsagePayloadSchema, async (payload) => {
  const { db, bus } = await getPorts();
  if (await priceUsage(db, payload)) await wakeJobRunners(bus);
});

defineJob(RESOLVE_PRICES_JOB, z.object({}), async () => {
  const { db, bus } = await getPorts();
  if (await resolveModelPrices(db, fetchModelsDev)) await wakeJobRunners(bus);
});
