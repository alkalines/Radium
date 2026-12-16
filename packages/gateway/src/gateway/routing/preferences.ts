import type { ProviderPreferencesValue } from "./extensions";
import type { ProviderPricing } from "contracts/gateway/provider";
import { selectionCandidateId, type SelectionCandidate } from "./selection";

export type RoutingSort = "price" | "throughput" | "latency";

/**
 * Per-unit USD ceilings from `provider.max_price`, normalized to numbers. Token ceilings
 * (`prompt`, `completion`, cache) are USD per MILLION tokens, while offer quotes are USD
 * per token; selection converts before comparing. Ceilings without an offer counterpart
 * (`request`, `image`, `audio`, `web_search`, `internal_reasoning`) fail closed during
 * selection. Only finite, non-negative values are honored; anything else becomes `NaN`,
 * which no price can satisfy.
 */
export type RoutingMaxPrice = {
  prompt?: number;
  completion?: number;
  request?: number;
  image?: number;
  audio?: number;
  web_search?: number;
  internal_reasoning?: number;
  input_cache_read?: number;
  input_cache_write?: number;
};

/**
 * Request-level provider preferences, normalized from the OpenRouter-compatible `provider`
 * field. Slugs name the workspace's Radium providers.
 */
export type RoutingPreferences = {
  only?: string[];
  ignore?: string[];
  order?: string[];
  allowFallbacks: boolean;
  sort?: RoutingSort;
  /** Only route to offers supporting every parameter in `requiredParameters`. */
  requireParameters?: boolean;
  /** Wire parameters actually present in the request, as offer `supported_parameters` names. */
  requiredParameters?: readonly string[];
  maxPrice?: RoutingMaxPrice;
};

// Request ordering outranks every owner priority (bounded to ±1,000,000).
const ORDER_PRIORITY_BASE = 3_000_000;
const SORT_PRIORITY_BASE = 2_000_000;

/**
 * Normalize the request `provider` field; a plain slug is a hard pin without fallbacks.
 * `requestedParameters` are the wire parameters present in the request (see
 * `requestedWireParameters`); they only take effect with `require_parameters`.
 */
export function routingPreferencesFromRequest(
  provider: string | ProviderPreferencesValue | undefined,
  requestedParameters: readonly string[] = [],
): RoutingPreferences {
  if (provider === undefined) return { allowFallbacks: true };
  if (typeof provider === "string") return { only: [provider], allowFallbacks: false };

  const sort = typeof provider.sort === "object" ? provider.sort.by : provider.sort;
  const requireParameters = provider.require_parameters ?? false;
  const maxPrice = routingMaxPrice(provider.max_price);
  return {
    ...(provider.only ? { only: provider.only } : {}),
    ...(provider.ignore ? { ignore: provider.ignore } : {}),
    ...(provider.order ? { order: provider.order } : {}),
    allowFallbacks: provider.allow_fallbacks ?? true,
    ...(sort ? { sort } : {}),
    ...(requireParameters
      ? { requireParameters, requiredParameters: [...requestedParameters] }
      : {}),
    ...(maxPrice ? { maxPrice } : {}),
  };
}

/** Normalize `max_price` values to numbers; non-finite or negative values stay `NaN` so they fail closed. */
function routingMaxPrice(
  maxPrice: ProviderPreferencesValue["max_price"],
): RoutingMaxPrice | undefined {
  if (!maxPrice) return undefined;
  const entries = [
    ["prompt", maxPrice.prompt],
    ["completion", maxPrice.completion],
    ["request", maxPrice.request],
    ["image", maxPrice.image],
    ["audio", maxPrice.audio],
    ["web_search", maxPrice.web_search],
    ["internal_reasoning", maxPrice.internal_reasoning],
    ["input_cache_read", maxPrice.input_cache_read],
    ["input_cache_write", maxPrice.input_cache_write],
  ] as const;
  const normalized: RoutingMaxPrice = {};
  for (const [field, value] of entries) {
    if (value === undefined) continue;
    const amount = Number(value);
    normalized[field] = Number.isFinite(amount) && amount >= 0 ? amount : NaN;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

/** Observed or catalogued values used by `sort`; missing values rank after known ones. */
export type ProviderMetrics = Map<
  string,
  { price?: number; throughput?: number; latency?: number }
>;

/**
 * Apply filters and ordering by rewriting candidate priorities, so the configured strategy
 * still balances among equally ranked providers. `only`/`ignore`, `require_parameters` and
 * `max_price` filter first (all fail closed on unknown offer data); `sort` then ranks every
 * remaining candidate; `order` places listed providers above everything else in list order.
 * With `allow_fallbacks: false`, only providers listed in `order` remain.
 */
export function applyRoutingPreferences<T extends SelectionCandidate>(
  candidates: T[],
  preferences: RoutingPreferences,
  metrics: ProviderMetrics,
): T[] {
  let result = candidates.filter(
    (candidate) =>
      (!preferences.only || preferences.only.includes(candidate.provider)) &&
      !preferences.ignore?.includes(candidate.provider) &&
      supportsRequiredParameters(candidate, preferences) &&
      withinMaxPrice(candidate, preferences),
  );

  if (preferences.sort) {
    const sort = preferences.sort;
    const values = [
      ...new Set(
        result
          .map((candidate) => metrics.get(candidate.provider)?.[sort])
          .filter((value): value is number => value !== undefined),
      ),
    ].sort((left, right) => (sort === "throughput" ? right - left : left - right));

    result = result.map((candidate) => {
      const value = metrics.get(candidate.provider)?.[sort];
      const rank = value === undefined ? values.length : values.indexOf(value);
      return { ...candidate, priority: SORT_PRIORITY_BASE - rank };
    });
  }

  const order = preferences.order;
  if (order) {
    result = result.flatMap((candidate) => {
      const index = order.indexOf(candidate.provider);
      if (index >= 0) return [{ ...candidate, priority: ORDER_PRIORITY_BASE - index }];
      return preferences.allowFallbacks ? [candidate] : [];
    });
  }

  // Without an explicit order, `allow_fallbacks: false` still bars provider failover:
  // Keep every engine offer of the chosen provider, including loaded local siblings.
  if (!preferences.allowFallbacks && !order && result.length > 1) {
    const best = result.reduce((left, right) => {
      if (right.priority !== left.priority) return right.priority > left.priority ? right : left;
      return selectionCandidateId(left).localeCompare(selectionCandidateId(right)) > 0
        ? right
        : left;
    });
    result = result.filter((candidate) => candidate.provider === best.provider);
  }

  return result;
}

/**
 * With `require_parameters`, every wire parameter present in the request must be in the
 * offer's `supported_parameters`. Unknown support fails closed.
 */
function supportsRequiredParameters(
  candidate: SelectionCandidate,
  preferences: RoutingPreferences,
): boolean {
  if (!preferences.requireParameters) return true;
  const supported = candidate.supportedParameters;
  if (!supported) return false;
  return (preferences.requiredParameters ?? []).every((parameter) => supported.includes(parameter));
}

/**
 * With `max_price`, every ceiling must hold against the offer's frozen per-token quote:
 * the base rates and every context-tier rate set (cost estimation applies a tier once the
 * prompt passes its context threshold). Ceilings with no offer counterpart fail closed,
 * as do missing, blank or unparseable prices.
 */
function withinMaxPrice(candidate: SelectionCandidate, preferences: RoutingPreferences): boolean {
  const maxPrice = preferences.maxPrice;
  if (!maxPrice) return true;
  const pricing = candidate.pricing;
  if (!ratesWithinCeilings(pricing, maxPrice)) return false;
  if (pricing?.tiers?.some((rates) => !ratesWithinCeilings(rates, maxPrice))) return false;
  // No offer price exists for these units, so no offer can prove compliance.
  return (
    maxPrice.request === undefined &&
    maxPrice.image === undefined &&
    maxPrice.audio === undefined &&
    maxPrice.web_search === undefined &&
    maxPrice.internal_reasoning === undefined
  );
}

/** Whether one per-token rate set satisfies every token ceiling in `maxPrice`. */
function ratesWithinCeilings(
  rates: ProviderPricing | undefined,
  maxPrice: RoutingMaxPrice,
): boolean {
  return (
    priceWithinCeiling(rates?.input, maxPrice.prompt) &&
    priceWithinCeiling(rates?.output, maxPrice.completion) &&
    priceWithinCeiling(rates?.cache_read, maxPrice.input_cache_read) &&
    priceWithinCeiling(rates?.cache_write, maxPrice.input_cache_write) &&
    (rates?.cache_write_1h === undefined ||
      priceWithinCeiling(rates.cache_write_1h, maxPrice.input_cache_write))
  );
}

/**
 * Whether a per-token USD price string satisfies a USD-per-million-tokens ceiling.
 * Unknown prices (missing, blank or unparseable) and non-finite ceilings fail closed; a blank catalogue rate is unknown, never zero.
 */
function priceWithinCeiling(
  price: string | undefined,
  ceilingPerMillion: number | undefined,
): boolean {
  if (ceilingPerMillion === undefined) return true;
  if (!Number.isFinite(ceilingPerMillion) || price === undefined || price.trim() === "")
    return false;
  const valuePerToken = Number(price);
  return (
    Number.isFinite(valuePerToken) &&
    valuePerToken >= 0 &&
    ceilingPerMillion / 1_000_000 >= valuePerToken
  );
}
