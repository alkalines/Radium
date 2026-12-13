import type { ProviderPricing } from "contracts/gateway/provider";
import type { RoutingStrategy } from "contracts/routing/settings";

/**
 * An eligible candidate as seen by the selection strategies. `provider` is the public
 * provider slug (pins, ordering and metrics key on it); `id` is the routing identity,
 * distinct only for sibling offers of one provider (Radium Local AI engine offers), and
 * absent reads as `provider`.
 */
export type SelectionCandidate = {
  provider: string;
  id?: string;
  /** Local offer key, when this candidate is one Radium Local AI engine offer. */
  offerKey?: string;
  priority: number;
  weight: number;
  /**
   * The offer's `supported_parameters` (OpenRouter names). Absent means unknown, which
   * fails closed when a request sets `require_parameters`.
   */
  supportedParameters?: readonly string[];
  /**
   * The offer's frozen per-token USD quote for this request (service tier / inference
   * mode applied). Absent means unknown, which fails closed under a `max_price` ceiling.
   */
  pricing?: ProviderPricing;
};

/** Routing identity of a selection candidate: its explicit id, else its provider slug. */
export function selectionCandidateId(candidate: SelectionCandidate): string {
  return candidate.id ?? candidate.provider;
}

/** Map supported upstream mode body controls to their common routing tier. */
export function inferenceModeTier(body?: {
  service_tier?: string;
  speed?: "fast" | "standard";
}): string | undefined {
  if (body?.service_tier) return body.service_tier === "fast" ? "priority" : body.service_tier;
  if (body?.speed) return body.speed === "fast" ? "priority" : "default";
  return undefined;
}

/** Select providers supporting the requested mode and effective tier, freezing the quote. */
export function providersForServiceTier<
  T extends {
    pricing: { input: string; output: string; cache_read?: string; cache_write?: string };
    service_tiers?: Array<{ id: string; pricing?: T["pricing"] }>;
    inference_modes?: Array<{
      id: string;
      pricing?: T["pricing"];
      provider_body: {
        service_tier?: string;
        speed?: "fast" | "standard";
        reasoning?: { mode: "standard" | "pro" };
      };
    }>;
  },
>(
  providers: T[],
  tier?: string,
  inferenceMode?: string,
): Array<
  T & {
    quote?: T["pricing"];
    inferenceMode?: NonNullable<T["inference_modes"]>[number];
  }
> {
  return providers.flatMap((provider) => {
    const mode = inferenceMode
      ? provider.inference_modes?.find((candidate) => candidate.id === inferenceMode)
      : undefined;
    if (inferenceMode && !mode) return [];
    const modeTier = inferenceModeTier(mode?.provider_body);
    const effectiveTier = tier ?? modeTier;
    const entry = provider.service_tiers?.find(
      (candidate) => (candidate.id === "fast" ? "priority" : candidate.id) === effectiveTier,
    );
    if (effectiveTier && effectiveTier !== "default" && !entry) return [];
    const modeApplies = mode && (!tier || tier === modeTier || (tier === "default" && !modeTier));
    let quote: T["pricing"] | undefined;
    if (modeApplies) {
      quote = mode.pricing ?? provider.pricing;
    } else if (!effectiveTier || effectiveTier === "default") {
      quote = entry?.pricing ?? provider.pricing;
    } else {
      quote = entry?.pricing;
    }
    return [{ ...provider, quote, inferenceMode: mode }];
  });
}

/** Persisted smooth weighted round-robin credits, keyed by candidate id (`provider`). */
export type WeightedState = Array<{ provider: string; current: number; weight: number }>;

/** Per workspace+model cursor shared by round-robin and weighted round-robin. */
export type SelectionCursor = {
  lastProvider?: string;
  weighted: WeightedState;
};

/**
 * Candidates in the highest priority tier, sorted by provider slug. Lower tiers are used
 * only when every higher-priority provider is excluded, matching CLIProxyAPI's strict tiers.
 */
export function highestPriorityTier<T extends SelectionCandidate>(candidates: T[]): T[] {
  if (candidates.length === 0) return [];
  const top = Math.max(...candidates.map((candidate) => candidate.priority));
  return candidates
    .filter((candidate) => candidate.priority === top)
    .sort((left, right) => selectionCandidateId(left).localeCompare(selectionCandidateId(right)));
}

/**
 * The loaded members of a tier, in tier order. Within one model pick the candidate id
 * identifies loaded-ness (markers are per candidate offer), so the strategy still rotates
 * among loaded members exactly as it would among the whole tier. When no member is loaded
 * the tier is returned unchanged, so stale or absent reports stay neutral and the existing
 * strategy decides.
 */
export function loadedSubset<T extends SelectionCandidate>(
  tier: readonly T[],
  loadedCandidates: ReadonlySet<string>,
): T[] {
  const loaded = tier.filter((candidate) => loadedCandidates.has(selectionCandidateId(candidate)));
  return loaded.length > 0 ? loaded : [...tier];
}

/**
 * Pick one provider from a single priority tier and return the updated cursor.
 * - `round-robin`: the first provider after the last pick in slug order, wrapping. Tracking
 *   identity instead of an index keeps rotation stable when the tier shrinks.
 * - `weighted-round-robin`: nginx smooth WRR; zero-weight providers are never picked.
 * - `fill-first`: always the first provider until it is excluded.
 */
export function pickFromTier<T extends SelectionCandidate>(
  strategy: RoutingStrategy,
  tier: T[],
  cursor: SelectionCursor,
): { picked: T; cursor: SelectionCursor } | undefined {
  if (strategy === "fill-first") {
    const picked = tier[0];
    return picked ? { picked, cursor } : undefined;
  }

  if (strategy === "round-robin") {
    const picked = roundRobinSuccessor(
      tier,
      (candidate) => selectionCandidateId(candidate),
      cursor.lastProvider,
    );
    return picked
      ? { picked, cursor: { ...cursor, lastProvider: selectionCandidateId(picked) } }
      : undefined;
  }

  const weighted = tier.filter((candidate) => candidate.weight > 0);
  if (weighted.length === 0) return undefined;
  const result = smoothWeightedStep(
    weighted,
    (candidate) => selectionCandidateId(candidate),
    cursor.weighted.map(({ provider, ...credit }) => ({ key: provider, ...credit })),
  );
  const state = result.credits.map(({ key, ...credit }) => ({ provider: key, ...credit }));
  return { picked: result.picked, cursor: { ...cursor, weighted: state } };
}

/**
 * The first item whose key sorts after `last`, wrapping to the first item; `items` must be sorted
 * by key. Following the last pick's identity instead of an index keeps rotation stable when an
 * item drops out or returns.
 */
export function roundRobinSuccessor<T>(
  items: T[],
  key: (item: T) => string,
  last: string | undefined,
): T | undefined {
  const next = last === undefined ? undefined : items.find((item) => key(item) > last);
  return next ?? items[0];
}

/** Smooth weighted round-robin credit of one candidate, keyed by its identity. */
export type SmoothCredit = { key: string; current: number; weight: number };

/**
 * One nginx smooth weighted round-robin step over candidates with positive weights. Credits
 * survive while a candidate is temporarily excluded; they reset only when its configured weight
 * changes.
 */
export function smoothWeightedStep<T extends { weight: number }>(
  candidates: T[],
  key: (candidate: T) => string,
  previous: SmoothCredit[],
): { picked: T; credits: SmoothCredit[] } {
  const credits = new Map(previous.map((entry) => [entry.key, entry]));
  let total = 0;
  let picked: T | undefined;
  let pickedCurrent = -Infinity;

  for (const candidate of candidates) {
    const id = key(candidate);
    const existing = credits.get(id);
    const current =
      (existing && existing.weight === candidate.weight ? existing.current : 0) + candidate.weight;
    credits.set(id, { key: id, current, weight: candidate.weight });
    total += candidate.weight;
    if (current > pickedCurrent) {
      picked = candidate;
      pickedCurrent = current;
    }
  }

  const chosen = picked!;
  const chosenCredit = credits.get(key(chosen))!;
  credits.set(chosenCredit.key, { ...chosenCredit, current: chosenCredit.current - total });
  return { picked: chosen, credits: [...credits.values()] };
}
