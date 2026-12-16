import type { DiscoveredModel } from "contracts/gateway/discovery";
import { fetchModelsDev, mapModelsDevModel, type ModelsDevApi } from "contracts/gateway/models-dev";
import {
  providerModelSchema,
  type ProviderSnapshot,
  type ProviderModel,
} from "contracts/gateway/provider";

type CatalogueMatcher = (item: DiscoveredModel, provider: string) => string | undefined;

/** Index once per listing. A second bare-id hit makes the fallback ambiguous even across authors. */
export function catalogueMatcher(rows: { slug: string; author: string }[]): CatalogueMatcher {
  const exact = new Set(rows.map((row) => row.slug));
  const bases = new Map<string, (typeof rows)[number] | null>();
  for (const row of rows) {
    const base = row.slug.slice(row.slug.lastIndexOf("/") + 1);
    bases.set(base, bases.has(base) ? null : row);
  }
  return (item: DiscoveredModel, provider: string) => {
    if (exact.has(item.upstreamId)) return item.upstreamId;
    if (item.catalogueSlug && exact.has(item.catalogueSlug)) return item.catalogueSlug;
    const row = bases.get(item.upstreamId);
    if (row?.author === provider) return row.slug;
    return undefined;
  };
}

/** Catalogue fetch shared across syncs in this process; refreshed hourly, failures uncached. */
let catalogueCache: { at: number; promise: Promise<ModelsDevApi> } | undefined;
const CATALOGUE_TTL_MS = 3_600_000;

function loadCatalogue(load: typeof fetchModelsDev) {
  if (load !== fetchModelsDev) return load(AbortSignal.timeout(10000));
  if (catalogueCache && Date.now() - catalogueCache.at < CATALOGUE_TTL_MS)
    return catalogueCache.promise;
  const promise = fetchModelsDev(AbortSignal.timeout(10000)).catch((error: unknown) => {
    catalogueCache = undefined;
    throw error;
  });
  catalogueCache = { at: Date.now(), promise };
  return promise;
}

/** Native values take precedence; enrichment never contributes ids to the listing. */
export async function enrichListing(
  snapshot: ProviderSnapshot,
  listing: DiscoveredModel[],
  load = fetchModelsDev,
) {
  const id = snapshot.catalogue_provider;
  if (
    !id ||
    !listing.some(
      (item) => !item.context || !item.maxOutput || !item.pricing?.input || !item.pricing.output,
    )
  )
    return listing;
  try {
    const catalogue = (await loadCatalogue(load))[id]?.models;
    if (!catalogue) return listing;
    return listing.map((item) => {
      const raw = catalogue[item.upstreamId];
      if (!raw || raw.id !== item.upstreamId) return item;
      const mapped = mapModelsDevModel(id, raw);
      const fallback = providerModelSchema.parse(mapped.provider);
      return {
        ...item,
        catalogueSlug: mapped.global.slug,
        author: item.author || mapped.global.author.slug,
        name: item.name || mapped.global.name,
        context: item.context || fallback.context,
        maxOutput: item.maxOutput || fallback.max_output,
        pricing: fillPricing(item.pricing, fallback.pricing),
        parameters: item.parameters ?? fallback.supported_parameters,
        type: item.type === "chat" ? mapped.global.type : (item.type ?? mapped.global.type),
      };
    });
  } catch {
    return listing;
  }
}
function fillPricing(current?: ProviderModel["pricing"], fallback?: ProviderModel["pricing"]) {
  const pricing = {
    ...current,
    input: current?.input || fallback?.input || "",
    output: current?.output || fallback?.output || "",
  };
  for (const field of ["cache_read", "cache_write", "cache_write_1h"] as const) {
    if (!pricing[field] && fallback?.[field]) pricing[field] = fallback[field];
  }
  if (!current?.tiers && fallback?.tiers) pricing.tiers = fallback.tiers;
  return pricing;
}

/** Apply only a complete result. Existing offers own their overrides, including explicit zero rates. */
export function applyListing(
  snapshot: ProviderSnapshot,
  listing: DiscoveredModel[],
  suppressedIds: string[],
  match: CatalogueMatcher,
) {
  const suppressed = new Set(suppressedIds);
  const present = new Map(
    listing.filter((item) => item.lifecycle !== "retired").map((item) => [item.upstreamId, item]),
  );
  const handled = new Set<string>();
  const models = new Set([
    ...snapshot.models.map((offer) => offer.model),
    ...(snapshot.disabled_models ?? []),
  ]);
  const offers: ProviderModel[] = snapshot.models.map((offer) => {
    const id = offer.upstream_model_id ?? offer.model;
    const item = present.get(id);
    handled.add(id);
    if (suppressed.has(id)) return offer;
    if (!item) return { ...offer, availability: "unavailable" };
    const { availability: _state, ...active } = offer;
    const pricing = fillPricing(offer.pricing, item.pricing);
    return {
      ...active,
      pricing,
      context: offer.context || item.context || 0,
      max_output: offer.max_output || item.maxOutput || 0,
      service_tiers: offer.service_tiers?.map((tier) =>
        tier.id === "default" && tier.source === "base"
          ? { ...tier, pricing: fillPricing(tier.pricing, pricing) }
          : tier,
      ),
    };
  });
  for (const [id, item] of present) {
    if (suppressed.has(id) || handled.has(id)) continue;
    const model = match(item, snapshot.catalogue_provider ?? snapshot.slug);
    if (!model || models.has(model)) continue;
    models.add(model);
    offers.push({
      model,
      upstream_model_id: id,
      pricing: fillPricing(item.pricing),
      context: item.context ?? 0,
      max_output: item.maxOutput ?? 0,
      moderated: false,
      supported_parameters: item.parameters ?? [],
    });
  }
  return offers;
}
