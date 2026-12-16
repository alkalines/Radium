import type { GlobalModel } from "contracts/gateway/models";
import { inArray, eq } from "drizzle-orm";
import { newId } from "platform/db/id";
import type { Database } from "platform/ports/types";
import {
  authors,
  models,
  workspaceModels,
  providerModelSync,
  workspaceCredentials,
} from "../db/schema/gateway";
import { listWorkspaceProviders, workspaceProviderView } from "./providers";
import { catalogueMatcher } from "./model-matching";
import { listingAdapters } from "./discovery";
/**
 * Add the global identity records an import needs: authors and models whose slug is new. Existing
 * global rows are never replaced, so one workspace cannot rewrite metadata another one sees.
 */
export async function ensureGlobalModels(
  db: Database,
  workspaceId: string,
  entries: { global: GlobalModel }[],
): Promise<void> {
  if (entries.length === 0) return;

  const newAuthors = new Map(
    entries.map((entry) => [entry.global.author.slug, entry.global.author]),
  );
  await db
    .insert(authors)
    .values([...newAuthors.values()].map((author) => ({ id: newId(), ...author })))
    .onConflictDoNothing({ target: authors.slug });
  const authorIds = new Map(
    (
      await db
        .select({ id: authors.id, slug: authors.slug })
        .from(authors)
        .where(inArray(authors.slug, [...newAuthors.keys()]))
    ).map((author) => [author.slug, author.id]),
  );

  const newModels = new Map(entries.map((entry) => [entry.global.slug, entry.global]));
  await db
    .insert(models)
    .values(
      [...newModels.values()].map((model) => ({
        id: newId(),
        slug: model.slug,
        name: model.name,
        authorId: authorIds.get(model.author.slug)!,
        launchDate: new Date(model.launch_date),
        type: model.type,
        description: model.description,
        warning: model.warning ?? null,
        modelWeights: model.model_weights ?? null,
        reasoning: model.reasoning,
        features: model.features,
        architecture: model.architecture,
        defaultParameters: model.default_parameters ?? null,
      })),
    )
    .onConflictDoNothing({ target: models.slug });
  await db
    .insert(workspaceModels)
    .values([...newModels.keys()].map((modelSlug) => ({ workspaceId, modelSlug })))
    .onConflictDoNothing();
}

/** Only owner procedures use this view. Derive candidates against current registrations and offers. */
export async function ownerProviders(db: Database, workspaceId: string) {
  const [providers, states, pool] = await Promise.all([
    listWorkspaceProviders(db, workspaceId),
    db.select().from(providerModelSync).where(eq(providerModelSync.workspaceId, workspaceId)),
    db
      .select({ slug: workspaceCredentials.provider, enabled: workspaceCredentials.enabled })
      .from(workspaceCredentials)
      .where(eq(workspaceCredentials.workspaceId, workspaceId)),
  ]);
  const match = catalogueMatcher(
    states.some((row) => row.lastListing.length)
      ? await db
          .select({ slug: models.slug, author: authors.slug })
          .from(models)
          .innerJoin(authors, eq(models.authorId, authors.id))
      : [],
  );
  return providers.map((row) => {
    const provider = workspaceProviderView(row);
    const state = states.find((entry) => entry.slug === provider.slug);
    const suppressedIds = state?.suppressedIds ?? [];
    const excluded = new Set([
      ...suppressedIds,
      ...provider.models.map((m) => m.upstream_model_id ?? m.model),
    ]);
    const candidates =
      state?.lastListing.filter(
        (item) =>
          item.lifecycle !== "retired" &&
          !excluded.has(item.upstreamId) &&
          !match(item, provider.catalogue_provider ?? provider.slug),
      ) ?? [];
    return {
      ...provider,
      sync: {
        supported: listingAdapters.includes(provider.npm),
        connected: pool.some((key) => key.slug === provider.slug && key.enabled),
        lastSyncedAt: state?.lastSyncedAt?.getTime(),
        lastAttemptAt: state?.lastAttemptAt?.getTime(),
        nextSyncAt: state?.nextSyncAt.getTime(),
        lastError: state?.lastError ?? null,
        assigned: state?.assigned ?? 0,
        suppressedIds,
        candidates,
      },
    };
  });
}

/** Include pre-registration snapshots without backfilling the workspace index. */
export async function registeredModels(db: Database, workspaceId: string) {
  const registrations = await db
    .select()
    .from(workspaceModels)
    .where(eq(workspaceModels.workspaceId, workspaceId));
  const providers = await listWorkspaceProviders(db, workspaceId);
  const registered = new Set(registrations.map((r) => r.modelSlug));
  const slugs = new Set(registered);
  for (const row of providers) for (const offer of row.snapshot.models) slugs.add(offer.model);
  if (!slugs.size) return [];
  const rows = await db
    .select({ model: models, author: { slug: authors.slug, name: authors.name } })
    .from(models)
    .innerJoin(authors, eq(models.authorId, authors.id))
    .where(inArray(models.slug, [...slugs]))
    .orderBy(models.name, models.slug);
  return rows.map(({ model, author }) => ({
    ...model,
    registered: registered.has(model.slug),
    author,
    launch_date: +model.launchDate,
    warning: model.warning ?? undefined,
    model_weights: model.modelWeights ?? undefined,
    default_parameters: model.defaultParameters ?? undefined,
  }));
}
