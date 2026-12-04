import type { ProviderPricing } from "./provider";

/**
 * BYOK completion usage and the operational cost estimate derived from it. Estimates, not charges:
 * nothing here debits a balance. Ported from Convex `src/usage/completion.ts`.
 */

/** Token usage of one completion; detail buckets are subsets of `prompt_tokens`. */
export type CompletionUsage = {
  prompt_tokens: number;
  completion_tokens: number;
  completion_tokens_details: {
    reasoning_tokens?: number | null;
  };
  prompt_tokens_details: {
    cached_tokens?: number | null;
    written_cache_tokens?: number | null;
    written_cache_tokens_1h?: number | null;
  };
};

/** Cost buckets in USD; `undefined` means a consumed bucket had no published rate. */
export type CompletionCostEstimate = {
  prompt: number | undefined;
  output: number | undefined;
  cacheRead: number | undefined;
  cacheWrite: number | undefined;
  cacheWrite1h: number | undefined;
  estimatedCost: number | undefined;
};

/** `fast` is the Responses API alias of `priority`. */
function canonicalTier(tier: string | undefined) {
  return tier === "fast" ? "priority" : tier;
}

/** Resolve a reported fallback tier against the provider's dispatch-time snapshot. */
export function servedTierQuote(
  requestedTier: string | undefined,
  servedTier: string | undefined,
  quote: ProviderPricing | undefined,
  tiers: Array<{ id: string; pricing?: ProviderPricing }> | undefined,
  defaultQuote?: ProviderPricing,
) {
  const requested = canonicalTier(requestedTier);
  const served = canonicalTier(servedTier);
  if (!served || served === (requested && requested !== "auto" ? requested : "default")) {
    return quote;
  }
  const entry = tiers?.find((candidate) => canonicalTier(candidate.id) === served);
  return entry?.pricing ?? (served === "default" ? defaultQuote : undefined);
}

/**
 * Whether the quote captured for `requestedTier` applies to a response served on `servedTier`
 * (absent served tier means the requested one).
 */
export function quoteAppliesToServedTier(
  requestedTier: string | undefined,
  servedTier: string | undefined,
) {
  const requested = canonicalTier(requestedTier);
  const served = canonicalTier(servedTier);
  return (
    served === undefined || served === (requested && requested !== "auto" ? requested : "default")
  );
}

/** Quote disjoint input buckets; an absent rate for consumed tokens makes the estimate unknown. */
export function estimateCompletionCost(
  usage: CompletionUsage,
  quote: ProviderPricing | undefined,
  cacheWriteTtlUnknown = false,
): CompletionCostEstimate {
  // Context thresholds apply to the whole request, using inclusive input usage before
  // subtracting cache buckets. An exact boundary still uses the lower schedule.
  let matchingTier: NonNullable<ProviderPricing["tiers"]>[number] | undefined;
  for (const tier of quote?.tiers ?? []) {
    if (usage.prompt_tokens <= tier.context) continue;
    if (!matchingTier || tier.context > matchingTier.context) matchingTier = tier;
  }
  const rates = matchingTier ?? quote;

  const read = usage.prompt_tokens_details.cached_tokens ?? 0;
  const written = usage.prompt_tokens_details.written_cache_tokens ?? 0;
  const written1h = usage.prompt_tokens_details.written_cache_tokens_1h ?? 0;

  const bucket = (tokens: number, rate: string | undefined): number | undefined => {
    if (tokens < 0 || !Number.isFinite(tokens)) return undefined;
    if (tokens === 0) return 0;
    if (rate === undefined || rate.trim() === "") return undefined;
    const value = Number(rate);
    return Number.isFinite(value) && value >= 0 ? tokens * value : undefined;
  };

  const prompt = bucket(usage.prompt_tokens - read - written, rates?.input);
  const output = bucket(usage.completion_tokens, rates?.output);
  const cacheRead = bucket(read, rates?.cache_read);
  const cacheWrite5m =
    cacheWriteTtlUnknown && written > 0
      ? undefined
      : bucket(written - written1h, rates?.cache_write);
  const cacheWrite1h = bucket(written1h, rates?.cache_write_1h);
  const cacheWrite =
    cacheWrite5m === undefined || cacheWrite1h === undefined
      ? undefined
      : cacheWrite5m + cacheWrite1h;

  let estimatedCost: number | undefined;
  if (
    quote &&
    prompt !== undefined &&
    output !== undefined &&
    cacheRead !== undefined &&
    cacheWrite !== undefined
  ) {
    estimatedCost = prompt + output + cacheRead + cacheWrite;
  }

  return { prompt, output, cacheRead, cacheWrite, cacheWrite1h, estimatedCost };
}
