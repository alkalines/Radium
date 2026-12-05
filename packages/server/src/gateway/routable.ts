import {
  type InferenceMode,
  type ProviderModel,
  type ProviderNpm,
  type ProviderPricing,
  type ServiceTier,
  type ProviderSnapshot,
} from "contracts/gateway/provider";
import { DEFAULT_PROVIDER_ROUTING, type ProviderRouting } from "contracts/routing/settings";
import { and, asc, eq, exists, inArray, isNull, sql } from "drizzle-orm";

import {
  authors,
  models,
  workspaceCredentials,
  workspaceProviders,
} from "platform/db/schema/gateway";
import type { Database } from "platform/ports/types";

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
  const offered = sql<ProviderModel | null>`jsonb_path_query_first(${workspaceProviders.snapshot}->'models', '$[*] ? (@.model == $slug)', jsonb_build_object('slug', ${modelSlug}::text))`;

  const rows = await db
    .select({
      slug: workspaceProviders.slug,
      info: sql<ProviderInfo>`${workspaceProviders.snapshot} - 'models'`,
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
  for (const row of rows) {
    if (!row.model) continue;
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
    if (row.credentialId) {
      provider.credentials.push({
        id: row.credentialId,
        priority: row.priority!,
        weight: row.weight!,
        secretName: row.secretName!,
      });
    }
  }

  const candidates = [...bySlug.values()].filter((provider) => provider.credentials.length > 0);
  if (candidates.length > 0) return candidates;

  // Error path only: tell the caller which part of the configuration is missing.
  if (bySlug.size > 0) {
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
    for (const offer of provider.snapshot.models) {
      const offers = offersBySlug.get(offer.model) ?? [];
      offers.push({
        slug: provider.slug,
        name: provider.snapshot.name,
        logo: provider.snapshot.catalogue_provider ?? provider.slug,
        offer,
      });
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

  const offered = sql`${workspaceProviders.snapshot}->'models' @> jsonb_build_array(jsonb_build_object('model', ${models.slug}))`;
  const rows = await db
    .selectDistinct({ slug: models.slug })
    .from(models)
    .innerJoin(
      workspaceProviders,
      and(
        eq(workspaceProviders.workspaceId, workspaceId),
        eq(workspaceProviders.enabled, true),
        isNull(workspaceProviders.deletedAt),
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
