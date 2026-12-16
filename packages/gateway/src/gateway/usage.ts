import { estimateCompletionCost, servedTierQuote } from "contracts/gateway/usage";
import { sql } from "drizzle-orm";

import { newId } from "platform/db/id";
import type { Database } from "platform/ports/types";
import type { genCallbackType } from "./openai/translator";
import { inferenceModeTier } from "./routing/selection";
import type { RoutableTarget } from "./routing/state";

/** A settled generation as the translator reports it. */
export type Generation = Parameters<genCallbackType>[0];

/** Operation kind of a recorded usage row: chat completions, embeddings, or decisions evaluations. */
export type CompletionKind = "completion" | "embedding" | "decisions";

/** One completion to record: who asked, which credential served it, and what it produced. */
export type CompletionRecord = {
  workspaceId: string;
  /** Gateway key of a direct call. */
  apiKeyId?: string;
  /** Chatroom attribution (T6): the chat and the member who sent the turn; set together. */
  chat?: { chatId: string; userId: string };
  /** Direct calls only: the client's own session id. */
  clientSession?: string;
  /** Requested global model slug. */
  model: string;
  target: RoutableTarget;
  /** Raw requested `service_tier`. */
  requestedServiceTier?: string;
  stream: boolean;
  canceled: boolean;
  genId: string;
  providerGenId: string;
  finishReason: string;
  /** Operation kind of the call; `completion` for every chat surface. */
  kind: CompletionKind;
  generation: Generation;
};

/**
 * The quote that applies to the tier the response was served on: the dispatch-time quote when it
 * was served as requested, else the served tier's snapshot price (`undefined` when unknown or the
 * provider reported no usage).
 */
export function servedQuote(
  target: RoutableTarget,
  requestedServiceTier: string | undefined,
  generation: Generation,
) {
  if (generation.usageUnavailable) return undefined;
  return servedTierQuote(
    !requestedServiceTier || requestedServiceTier === "auto"
      ? inferenceModeTier(target.inferenceMode?.provider_body)
      : requestedServiceTier,
    generation.serviceTier,
    target.quote,
    target.service_tiers,
    target.pricing,
  );
}

/**
 * Record one BYOK completion in a single statement (port of Convex `keys.recordCompletion`, which
 * took ~6 reads and up to 3 writes): the model id is resolved by slug, the credential is linked only
 * if it still exists in this workspace provider (a credential removed mid-request leaves `null`),
 * and a budgeted credential's limit snapshot is marked for a budget recompute in the same
 * statement. The cost estimate uses the quote frozen at dispatch. Returns the completion id, or
 * `null` when the model no longer exists (models are never deleted, so this does not happen in
 * practice). The caller authorized the workspace; chat attribution is checked by its caller (T6).
 */
export async function recordCompletion(
  db: Database,
  record: CompletionRecord,
): Promise<string | null> {
  const { generation, target } = record;
  const usage = generation.usage;
  const quote = servedQuote(target, record.requestedServiceTier, generation);
  const estimate = estimateCompletionCost(usage, quote, generation.cacheWriteTtlUnknown);
  const requested =
    record.requestedServiceTier === "fast" ? "priority" : record.requestedServiceTier;
  const quoteSource =
    target.service_tiers?.find((tier) => tier.id === requested)?.source ??
    (record.requestedServiceTier && !["auto", "default"].includes(record.requestedServiceTier)
      ? "configured"
      : "catalog");
  const json = (value: unknown) => (value === undefined ? null : JSON.stringify(value));

  const [row] = await db.execute<{ id: string }>(sql`
    with model as (
      select id from models where slug = ${record.model}
    ), credential as (
      select id, budget from workspace_credentials
      where id = ${target.credential.id}
        and workspace_id = ${record.workspaceId}
        and provider = ${target.slug}
    ), inserted as (
      insert into chat_completions (
        id, workspace_id, api_key_id, chat_id, user_id, client_session, provider, credential_id,
        model_id, streamed, canceled, requested_service_tier, inference_mode, quote_source, quote,
        gen_id, provider_gen_id, kind, prompt_tokens, completion_tokens, reasoning_tokens, cached_tokens,
        written_cache_tokens, written_cache_tokens_1h, ttft_ms, gen_time_ms, finish_reason,
        served_service_tier, served_quote, prompt_cost, completion_cost, cache_read_cost,
        cache_write_cost, cache_write_1h_cost, estimated_cost, reported_cost,
        upstream_inference_cost, cost
      )
      select
        ${newId()}, ${record.workspaceId}, ${record.apiKeyId ?? null}, ${record.chat?.chatId ?? null},
        ${record.chat?.userId ?? null}, ${record.chat ? null : (record.clientSession ?? null)},
        ${target.slug}, (select id from credential), model.id, ${record.stream}, ${record.canceled},
        ${record.requestedServiceTier ?? null}, ${target.inferenceMode?.id ?? null}, ${quoteSource},
        ${json(target.quote)}::jsonb, ${record.genId}, ${record.providerGenId}, ${record.kind},
        ${usage.prompt_tokens}, ${usage.completion_tokens},
        ${usage.completion_tokens_details.reasoning_tokens ?? null}::integer,
        ${usage.prompt_tokens_details.cached_tokens ?? null}::integer,
        ${usage.prompt_tokens_details.written_cache_tokens ?? null}::integer,
        ${usage.prompt_tokens_details.written_cache_tokens_1h ?? null}::integer,
        ${generation.ttft}, ${generation.genTime}, ${record.finishReason},
        ${generation.serviceTier ?? null}, ${json(quote)}::jsonb,
        ${estimate.prompt ?? null}::float8, ${estimate.output ?? null}::float8,
        ${estimate.cacheRead ?? null}::float8, ${estimate.cacheWrite ?? null}::float8,
        ${estimate.cacheWrite1h ?? null}::float8, ${estimate.estimatedCost ?? null}::float8,
        ${generation.reportedCost ?? null}::float8, ${generation.upstreamInferenceCost ?? null}::float8,
        ${generation.reportedCost ?? estimate.estimatedCost ?? null}::float8
      from model
      returning id
    ), budget as (
      update credential_limits set budget_pending_at = coalesce(budget_pending_at, now())
      where credential_id = (select id from credential where budget is not null)
        and exists (select 1 from inserted)
    )
    select id from inserted
  `);
  return row?.id ?? null;
}
