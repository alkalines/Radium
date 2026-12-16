import {
  localAiCandidateId,
  localAiOfferKey,
  RADIUM_LOCAL_AI_NPM,
  type InferenceMode,
  type ProviderModel,
  type ProviderNpm,
  type ProviderPricing,
  type ServiceTier,
  type ProviderSnapshot,
} from "contracts/gateway/provider";
import { DEFAULT_PROVIDER_ROUTING, type ProviderRouting } from "contracts/routing/settings";
import { and, asc, eq, exists, inArray, isNull, sql } from "drizzle-orm";

import { authors, models, workspaceCredentials, workspaceProviders } from "../db/schema/gateway";
import type { Database } from "platform/ports/types";
import type { CompletionKind } from "./usage";

/**
 * A request the Gateway cannot route because of the request or the workspace configuration
 * (unknown model, no provider, no credential). `status` is the HTTP status to answer with.
 */
export class GatewayRequestError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 = 400,
  ) {
    super(message);
    this.name = "GatewayRequestError";
  }
}

/**
 * One enabled credential of a routable provider. Values are not decrypted here: the router picks
 * first and decrypts only the chosen credential (`readCredentialValues`).
 */
export type RoutableCredential = {
  id: string;
  /** Tier inside the provider; higher is tried first. */
  priority: number;
  /** Share inside the provider for `weighted-round-robin`. */
  weight: number;
  /** Secret Store name inside the provider namespace. */
  secretName: string;
};

/** An enabled workspace provider offering the requested model, with its enabled credentials. */
export type RoutableProvider = {
  workspaceId: string;
  slug: string;
  name: string;
  npm: ProviderNpm;
  /** Credential value names; the first non-empty one is the API key. */
  env: string[];
  doc?: string;
  baseURL?: string;
  /**
   * Routing identity of this candidate: the provider slug for ordinary providers, or
   * `slug~offerKey` for one engine offer of the Radium Local AI provider (whose offers share
   * the slug). Absent reads as the slug. User-facing surfaces keep using `slug`.
   */
  candidateId?: string;
  /** Engine endpoint serving this offer (Radium Local AI offers only); see `candidateId`. */
  endpoint?: string;
  /** Offer key of this candidate (Radium Local AI offers only), for loaded-marker reads. */
  offerKey?: string;
  credentialType?: ProviderSnapshot["credential_type"];
  /** Provider `oauth_flow`; identifies subscription limit adapters. */
  oauthFlow?: string;
  /** Upstream model id sent to the provider. */
  modelId: string;
  /** The provider's offer of the model (pricing, tiers, modes, parameters). */
  model: ProviderModel;
  pricing: ProviderPricing;
  service_tiers?: ServiceTier[];
  inference_modes?: InferenceMode[];
  routing: ProviderRouting;
  /** Never empty; in creation order, which breaks fill-first ties inside a priority tier. */
  credentials: RoutableCredential[];
};

type ProviderInfo = Omit<ProviderSnapshot, "models">;

/** Routing identity of a routable candidate: its explicit candidate id, else its slug. */
export function routableCandidateId(
  provider: Pick<RoutableProvider, "candidateId" | "slug">,
): string {
  return provider.candidateId ?? provider.slug;
}

/**
 * Refuse an operation the catalogue type cannot serve, before any routing or upstream call:
 * embedding models serve only embeddings, decisions models only decisions/extractions, chat
 * models only completions. An unknown slug passes through so {@link resolveRoutableProviders}
 * keeps answering the 404. The mismatch is an explicit 400.
 */
export async function assertModelKind(
  db: Database,
  modelSlug: string,
  kind: CompletionKind,
): Promise<void> {
  const [row] = await db
    .select({ type: models.type })
    .from(models)
    .where(eq(models.slug, modelSlug))
    .limit(1);
  if (!row) return;
  let required: "chat" | "embedding" | "decisions" = "chat";
  if (kind === "embedding") required = "embedding";
  else if (kind === "decisions") required = "decisions";
  if (row.type === required) return;
  throw new GatewayRequestError(
    `Model ${modelSlug} is a ${row.type} model, not a ${required} model.`,
  );
}

/**
 * Enabled, non-tombstoned providers of the workspace that offer `modelSlug`, with their enabled
 * credentials and owner routing overrides, in configuration order. One statement: the snapshot's
 * matching model is extracted in SQL, so large snapshots are not shipped per request.
 *
 * Throws {@link GatewayRequestError} when the model is unknown, no provider offers it, or none of
 * those providers has an enabled credential. The caller must have authorized the workspace (API
 * key, session, Worker) and checked it is not archived.
 */
export async function resolveRoutableProviders(
  db: Database,
  workspaceId: string,
  modelSlug: string,
): Promise<RoutableProvider[]> {
  const offered = sql<ProviderModel | null>`jsonb_path_query_first(${workspaceProviders.snapshot}->'models', '$[*] ? (@.model == $slug && !(exists(@.availability)))', jsonb_build_object('slug', ${modelSlug}::text))`;

  const rows = await db
    .select({
      slug: workspaceProviders.slug,
      info: sql<ProviderInfo>`${workspaceProviders.snapshot} - 'models' - 'disabled_models'`,
      // The one Radium Local AI provider carries several offers of one catalogue model (one
      // per engine endpoint), which the scalar extraction below cannot return; its full
      // snapshot ships only for that adapter and is expanded into candidates in JS.
      snapshot: sql<ProviderSnapshot | null>`case when ${workspaceProviders.snapshot}->>'npm' = ${RADIUM_LOCAL_AI_NPM} then ${workspaceProviders.snapshot} else null end`,
      model: offered,
      routing: workspaceProviders.routing,
      credentialId: workspaceCredentials.id,
      priority: workspaceCredentials.priority,
      weight: workspaceCredentials.weight,
      secretName: workspaceCredentials.secretName,
    })
    .from(workspaceProviders)
    .innerJoin(models, eq(models.slug, modelSlug))
    .leftJoin(
      workspaceCredentials,
      and(
        eq(workspaceCredentials.workspaceId, workspaceProviders.workspaceId),
        eq(workspaceCredentials.provider, workspaceProviders.slug),
        eq(workspaceCredentials.enabled, true),
      ),
    )
    .where(
      and(
        eq(workspaceProviders.workspaceId, workspaceId),
        eq(workspaceProviders.enabled, true),
        isNull(workspaceProviders.deletedAt),
        sql`not coalesce((${workspaceProviders.snapshot}->'disabled_models') @> jsonb_build_array(${modelSlug}::text),false)`,
        sql`${workspaceProviders.snapshot}->'models' @> jsonb_build_array(jsonb_build_object('model', ${modelSlug}::text))`,
      ),
    )
    .orderBy(
      asc(workspaceProviders.createdAt),
      asc(workspaceProviders.id),
      asc(workspaceCredentials.createdAt),
      asc(workspaceCredentials.id),
    );

  const bySlug = new Map<string, RoutableProvider>();
  const localBySlug = new Map<string, LocalProviderAccumulator>();
  const order: string[] = [];
  for (const row of rows) {
    if (!row.model) continue;
    if (!order.includes(row.slug)) order.push(row.slug);
    const credential: RoutableCredential | undefined = row.credentialId
      ? {
          id: row.credentialId,
          priority: row.priority!,
          weight: row.weight!,
          secretName: row.secretName!,
        }
      : undefined;

    if (row.info.npm === RADIUM_LOCAL_AI_NPM && row.snapshot) {
      let local = localBySlug.get(row.slug);
      if (!local) {
        local = {
          slug: row.slug,
          info: row.info,
          snapshot: row.snapshot,
          routing: row.routing ?? DEFAULT_PROVIDER_ROUTING,
          credentials: [],
        };
        localBySlug.set(row.slug, local);
      }
      if (credential) local.credentials.push(credential);
      continue;
    }

    let provider = bySlug.get(row.slug);
    if (!provider) {
      provider = {
        workspaceId,
        slug: row.slug,
        name: row.info.name,
        npm: row.info.npm,
        env: row.info.env,
        doc: row.info.doc,
        baseURL: row.info.api,
        credentialType: row.info.credential_type,
        oauthFlow: row.info.oauth_flow,
        modelId: row.model.upstream_model_id ?? modelSlug,
        model: row.model,
        pricing: row.model.pricing,
        service_tiers: row.model.service_tiers,
        inference_modes: row.model.inference_modes,
        routing: row.routing ?? DEFAULT_PROVIDER_ROUTING,
        credentials: [],
      };
      bySlug.set(row.slug, provider);
    }
    if (credential) provider.credentials.push(credential);
  }

  // Assemble in configuration order: ordinary providers as-is, the local provider expanded
  // to one candidate per matching engine offer (all sharing its credentials and routing).
  const assembled: RoutableProvider[] = [];
  for (const slug of order) {
    const local = localBySlug.get(slug);
    if (local) {
      assembled.push(...localOfferCandidates(local, workspaceId, modelSlug));
      continue;
    }
    const provider = bySlug.get(slug);
    if (provider) assembled.push(provider);
  }

  const candidates = assembled.filter((provider) => provider.credentials.length > 0);
  if (candidates.length > 0) return candidates;

  // Error path only: tell the caller which part of the configuration is missing.
  if (order.length > 0) {
    throw new GatewayRequestError(`No BYOK credentials configured for model ${modelSlug}.`);
  }
  const [known] = await db
    .select({ id: models.id })
    .from(models)
    .where(eq(models.slug, modelSlug))
    .limit(1);
  if (!known) throw new GatewayRequestError(`Unknown model: ${modelSlug}`, 404);
  throw new GatewayRequestError(`Model ${modelSlug} has no configured providers.`);
}

/** Credentials gathered for the Radium Local AI provider while its offers expand. */
type LocalProviderAccumulator = {
  slug: string;
  info: ProviderInfo;
  snapshot: ProviderSnapshot;
  routing: ProviderRouting;
  credentials: RoutableCredential[];
};

/** One candidate per matching engine offer of the local provider, in snapshot order. */
function localOfferCandidates(
  local: LocalProviderAccumulator,
  workspaceId: string,
  modelSlug: string,
): RoutableProvider[] {
  const candidates: RoutableProvider[] = [];
  for (const offer of local.snapshot.models) {
    if (offer.availability || offer.model !== modelSlug) continue;
    const offerKey = localAiOfferKey(offer);
    candidates.push({
      workspaceId,
      slug: local.slug,
      name: local.info.name,
      npm: local.info.npm,
      env: local.info.env,
      doc: local.info.doc,
      baseURL: local.info.api,
      endpoint: offer.endpoint ?? local.info.api,
      candidateId: localAiCandidateId(local.slug, offerKey),
      offerKey,
      credentialType: local.info.credential_type,
      oauthFlow: local.info.oauth_flow,
      modelId: offer.upstream_model_id ?? modelSlug,
      model: offer,
      pricing: offer.pricing,
      service_tiers: offer.service_tiers,
      inference_modes: offer.inference_modes,
      routing: local.routing,
      credentials: local.credentials,
    });
  }
  return candidates;
}

/** A global model and the routable providers offering it, in configuration order. */
export type RoutableModel = {
  model: typeof models.$inferSelect;
  author: { slug: string; name: string };
  providers: Array<{
    slug: string;
    name: string;
    /** models.dev provider id for the logo, else the slug. */
    logo: string;
    offer: ProviderModel;
  }>;
};

/**
 * Every model the workspace can route right now: offered by an enabled, non-tombstoned provider
 * that has at least one enabled credential — the same condition {@link resolveRoutableProviders}
 * applies, so listing and routing never disagree. Ordered by model slug.
 */
export async function listRoutableModels(
  db: Database,
  workspaceId: string,
): Promise<RoutableModel[]> {
  const usable = db
    .select({ one: sql`1` })
    .from(workspaceCredentials)
    .where(
      and(
        eq(workspaceCredentials.workspaceId, workspaceProviders.workspaceId),
        eq(workspaceCredentials.provider, workspaceProviders.slug),
        eq(workspaceCredentials.enabled, true),
      ),
    );
  const providers = await db
    .select({ slug: workspaceProviders.slug, snapshot: workspaceProviders.snapshot })
    .from(workspaceProviders)
    .where(
      and(
        eq(workspaceProviders.workspaceId, workspaceId),
        eq(workspaceProviders.enabled, true),
        isNull(workspaceProviders.deletedAt),
        exists(usable),
      ),
    )
    .orderBy(asc(workspaceProviders.createdAt), asc(workspaceProviders.id));

  const offersBySlug = new Map<string, RoutableModel["providers"]>();
  for (const provider of providers) {
    const disabled = new Set(provider.snapshot.disabled_models);
    for (const offer of provider.snapshot.models) {
      if (offer.availability || disabled.has(offer.model)) continue;
      const offers = offersBySlug.get(offer.model) ?? [];
      // The Radium Local AI provider may offer one catalogue model from several engines;
      // the listing names providers, so its sibling offers collapse to the first entry.
      if (!offers.some((existing) => existing.slug === provider.slug)) {
        offers.push({
          slug: provider.slug,
          name: provider.snapshot.name,
          logo: provider.snapshot.catalogue_provider ?? provider.slug,
          offer,
        });
      }
      offersBySlug.set(offer.model, offers);
    }
  }
  if (offersBySlug.size === 0) return [];

  const rows = await db
    .select({ model: models, author: { slug: authors.slug, name: authors.name } })
    .from(models)
    .innerJoin(authors, eq(authors.id, models.authorId))
    .where(inArray(models.slug, [...offersBySlug.keys()]))
    .orderBy(asc(models.slug));

  return rows.map((row) => ({ ...row, providers: offersBySlug.get(row.model.slug)! }));
}

/**
 * Which of `slugs` the workspace can route (see {@link listRoutableModels}); one statement, for
 * validating and resolving the default and title models.
 */
export async function routableModelSlugs(
  db: Database,
  workspaceId: string,
  slugs: string[],
): Promise<Set<string>> {
  if (slugs.length === 0) return new Set();

  const offered = sql`jsonb_path_exists(${workspaceProviders.snapshot}->'models', '$[*] ? (@.model == $slug && !(exists(@.availability)))', jsonb_build_object('slug', ${models.slug}))`;
  const rows = await db
    .selectDistinct({ slug: models.slug })
    .from(models)
    .innerJoin(
      workspaceProviders,
      and(
        eq(workspaceProviders.workspaceId, workspaceId),
        eq(workspaceProviders.enabled, true),
        isNull(workspaceProviders.deletedAt),
        sql`not coalesce((${workspaceProviders.snapshot}->'disabled_models') @> jsonb_build_array(${models.slug}),false)`,
        offered,
      ),
    )
    .innerJoin(
      workspaceCredentials,
      and(
        eq(workspaceCredentials.workspaceId, workspaceProviders.workspaceId),
        eq(workspaceCredentials.provider, workspaceProviders.slug),
        eq(workspaceCredentials.enabled, true),
      ),
    )
    .where(inArray(models.slug, slugs));
  return new Set(rows.map((row) => row.slug));
}
