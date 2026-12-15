import { mapModelsDevModel, type ModelsDevApi } from "contracts/gateway/models-dev";
import type { DiscoveredModel } from "contracts/gateway/discovery";
import type { ProviderModel } from "contracts/gateway/provider";
import type { GlobalModel } from "contracts/gateway/models";
import type { ModelProviderOption } from "@/components/models/model-options";
import type { WorkspaceProviderView } from "./model-manager-dialog";

export type WizardChoice = {
  model: GlobalModel;
  providers: ModelProviderOption[];

  catalogue: Map<string, ProviderModel>;
  native: Map<string, DiscoveredModel>;
};

type Listing = { slug: string; models: DiscoveredModel[] };

/** Never combine prices or upstream aliases across distinct connections. Catalogue identity wins ties. */
export function modelChoices(
  catalogue: ModelsDevApi,
  providers: WorkspaceProviderView[],
  listings?: Listing[],
  stored: GlobalModel[] = [],
): WizardChoice[] {
  const rows = new Map<string, WizardChoice>();
  const uniqueIds = new Map<string, WizardChoice | null>();
  const aliases = new Map<string, WizardChoice>();
  function add(model: GlobalModel, provider: ModelProviderOption) {
    let choice = rows.get(model.slug);
    if (!choice) {
      choice = { model, providers: [], catalogue: new Map(), native: new Map() };
      rows.set(model.slug, choice);
    }
    if (!choice.providers.some((p) => p.id === provider.id)) choice.providers.push(provider);
    return choice;
  }
  for (const provider of Object.values(catalogue)) {
    for (const raw of Object.values(provider.models ?? {})) {
      const mapped = mapModelsDevModel(provider.id, raw);
      const choice = add(mapped.global, {
        id: provider.id,
        name: provider.name,
        logo: provider.id,
      });
      choice.catalogue.set(provider.id, mapped.provider);
      const base = mapped.global.slug.slice(mapped.global.slug.lastIndexOf("/") + 1);
      const previous = uniqueIds.get(base);
      uniqueIds.set(base, previous === undefined || previous === choice ? choice : null);
      aliases.set(`${provider.id}/${raw.id}`, choice);
    }
  }
  const byProvider = new Map(listings?.map((source) => [source.slug, source.models]));
  const known = new Map(stored.map((model) => [model.slug, model]));
  for (const provider of providers) {
    const source = provider.catalogue_provider ?? provider.slug;
    const logo = { id: provider.slug, name: provider.name, logo: source };
    const native = byProvider.get(provider.slug) ?? provider.sync.candidates;
    for (const item of native) {
      const global = nativeModel(item, source);
      const match =
        aliases.get(`${source}/${item.upstreamId}`) ??
        rows.get(item.catalogueSlug ?? global.slug) ??
        (!item.author ? uniqueIds.get(item.upstreamId) : undefined);
      const choice = add(match?.model ?? global, logo);
      choice.native.set(provider.slug, item);
    }
    for (const offer of provider.models) {
      const model = known.get(offer.model);
      if (model) add(model, logo);
    }
  }
  return [...rows.values()].sort((a, b) => a.model.name.localeCompare(b.model.name));
}

function nativeModel(item: DiscoveredModel, source: string): GlobalModel {
  const lab = item.author || source;
  const { global } = mapModelsDevModel(lab, {
    id: item.upstreamId,
    name: item.name || item.upstreamId,
    type: item.type,
    reasoning: item.parameters?.includes("reasoning"),
    modalities: { input: item.inputs, output: item.outputs },
  });
  return { ...global, type: item.type ?? global.type };
}

/** Keep the full merged records for configuration. Only the picker projection hides providers. */
export function catalogueView(
  choices: WizardChoice[],
  providers: WorkspaceProviderView[],
  showUnavailable: boolean,
  showUnconfigured: boolean,
) {
  const connections = providers.map(indexConnection);
  const configured = new Set(connections.flatMap((c) => [c.source, c.provider.slug]));
  const result: WizardChoice[] = [];
  for (const choice of choices) {
    const slug = choice.model.slug;
    const logos = new Map<string, ModelProviderOption>();
    let available = false;
    for (const { provider, source, offered, canServe } of connections) {
      const native = choice.native.get(provider.slug);
      const entry = choice.catalogue.get(source);
      if (!native && !entry && !offered.has(slug)) continue;
      logos.set(provider.slug, { id: provider.slug, name: provider.name, logo: source });
      if (canServe(slug, native, entry)) available = true;
    }
    if (!available && !showUnavailable) continue;
    if (showUnconfigured) {
      for (const logo of choice.providers) {
        if (!configured.has(logo.id)) logos.set(logo.id, logo);
      }
    }
    result.push({ ...choice, providers: [...logos.values()] });
  }
  return result;
}

function indexConnection(provider: WorkspaceProviderView) {
  const offered = new Set(provider.models.map((m) => m.model));
  const active = new Set(provider.models.filter((m) => !m.availability).map((m) => m.model));
  const blocked = new Set(provider.disabled_models);
  const suppressed = new Set(provider.sync.suppressedIds);
  function canServe(slug: string, native?: DiscoveredModel, entry?: ProviderModel) {
    if (!provider.enabled || !provider.sync.connected || blocked.has(slug)) return false;
    if (offered.has(slug)) return active.has(slug);
    // After a successful listing, a catalogue entry alone is no longer evidence of access.
    if (!native && provider.sync.lastSyncedAt) return false;
    return !suppressed.has(native?.upstreamId ?? entry?.upstream_model_id ?? slug);
  }
  return { provider, source: provider.catalogue_provider ?? provider.slug, offered, canServe };
}
