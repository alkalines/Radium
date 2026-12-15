import { globalModelSchema, type GlobalModel } from "contracts/gateway/models";
import type { ProviderModel } from "contracts/gateway/provider";
import { shiftPrice, type WorkspaceProviderView } from "./model-manager-dialog";
import type { WizardChoice } from "./model-choices";

export type ProviderDraft = {
  provider: WorkspaceProviderView;
  enabled: boolean;
  source: "Existing offer" | "Provider listing" | "models.dev" | "Manual";
  offer: ProviderModel;
  upstreamId: string;
  input: string;
  output: string;
};

/** Author corrections update the suggested namespace, leaving an explicitly edited ID alone. */
export function registrationDraft(
  model: GlobalModel | undefined,
  author: GlobalModel["author"] | undefined,
) {
  if (!model || !author?.slug.trim() || !author.name.trim()) return undefined;
  const prefix = `${model.author.slug}/`;
  let slug = model.slug.trim();
  if (slug.startsWith(prefix)) slug = `${author.slug.trim()}/${slug.slice(prefix.length)}`;
  if (!slug || slug.endsWith("/")) return undefined;
  const parsed = globalModelSchema.safeParse({
    ...model,
    slug,
    name: model.name.trim(),
    author: { name: author.name.trim(), slug: author.slug.trim() },
  });
  return parsed.success ? parsed.data : undefined;
}

function mergePricing(
  preferred?: ProviderModel["pricing"],
  fallback?: ProviderModel["pricing"],
): ProviderModel["pricing"] {
  const pricing = { input: "", output: "", ...fallback };
  if (!preferred) return pricing;
  for (const key of ["input", "output", "cache_read", "cache_write", "cache_write_1h"] as const) {
    if (preferred[key]) pricing[key] = preferred[key];
  }
  if (preferred.tiers) pricing.tiers = preferred.tiers;
  return pricing;
}

function suggestion(
  choice: WizardChoice | undefined,
  model: GlobalModel,
  provider: WorkspaceProviderView,
): ProviderModel {
  const native = choice?.native.get(provider.slug);
  const catalogue = choice?.catalogue.get(provider.catalogue_provider ?? provider.slug);
  const pricing = mergePricing(catalogue?.pricing, native?.pricing);
  const defaults = catalogue ?? {
    context: 0,
    max_output: 0,
    moderated: false,
    supported_parameters: native?.parameters ?? [],
  };
  return {
    ...catalogue,
    model: model.slug,
    upstream_model_id: native?.upstreamId ?? catalogue?.upstream_model_id ?? model.slug,
    pricing,
    context: defaults.context || native?.context || 0,
    max_output: defaults.max_output || native?.maxOutput || 0,
    supported_parameters: defaults.supported_parameters,
    moderated: defaults.moderated,
  };
}

/** Existing offers are read-only during registration. An absent native listing is not proof of availability. */
export function providerDrafts(
  providers: WorkspaceProviderView[],
  model: GlobalModel,
  choice?: WizardChoice,
): ProviderDraft[] {
  const drafts: ProviderDraft[] = [];
  for (const provider of providers) {
    const existing = provider.models.find((offer) => offer.model === model.slug);
    if (!existing && provider.npm === "radium-local-ai") continue;
    const offer = existing ?? suggestion(choice, model, provider);
    const upstreamId = offer.upstream_model_id ?? model.slug;
    let source: ProviderDraft["source"] = "Manual";
    if (existing) source = "Existing offer";
    else if (choice?.native.has(provider.slug)) source = "Provider listing";
    else if (choice?.catalogue.has(provider.catalogue_provider ?? provider.slug))
      source = "models.dev";
    const suggested =
      source === "Provider listing" || (source === "models.dev" && !provider.sync.lastSyncedAt);
    const enabled =
      !provider.disabled_models?.includes(model.slug) &&
      (Boolean(existing) ||
        (provider.enabled && suggested && !provider.sync.suppressedIds.includes(upstreamId)));
    drafts.push({
      provider,
      enabled,
      source,
      offer,
      upstreamId,
      input: shiftPrice(offer.pricing.input, 6),
      output: shiftPrice(offer.pricing.output, 6),
    });
  }
  return drafts.sort((a, b) => Number(b.enabled) - Number(a.enabled));
}

export function validDraft(row: ProviderDraft) {
  if (!row.enabled || row.source === "Existing offer") return true;
  if (!row.upstreamId.trim() || row.upstreamId.trim().length > 256) return false;
  if (
    ![row.offer.context, row.offer.max_output].every(
      (value) => Number.isSafeInteger(value) && value >= 0,
    )
  )
    return false;
  return [row.input, row.output].every(
    (rate) => !rate || (/^(?:\d+\.?\d*|\.\d+)$/.test(rate) && Number.isFinite(Number(rate))),
  );
}

/** Send only explicitly reviewed offers; preserve default-tier consistency when correcting a quote. */
export function reviewedProvider(row: ProviderDraft) {
  const access = { slug: row.provider.slug, enabled: row.enabled };
  if (!row.enabled || row.source === "Existing offer") return access;
  const pricing = {
    ...row.offer.pricing,
    input: shiftPrice(row.input, -6),
    output: shiftPrice(row.output, -6),
  };
  const service_tiers = row.offer.service_tiers?.map((tier) =>
    tier.id === "default" ? { ...tier, pricing } : tier,
  );
  return {
    ...access,
    offer: { ...row.offer, pricing, service_tiers, upstream_model_id: row.upstreamId.trim() },
  };
}
