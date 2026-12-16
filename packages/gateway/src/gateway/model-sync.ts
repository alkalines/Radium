import { and, eq, isNull, sql, exists, or, lte, inArray } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { MAX_PROVIDER_MODELS } from "contracts/gateway/provider";
import type { DiscoveredModel } from "contracts/gateway/discovery";
import { workspaces } from "platform/db/schema/workspaces";
import type { Database } from "platform/ports/types";
import { defineJobType } from "platform/jobs/registry";
import type { GatewayDeps } from "../deps";
import {
  workspaceProviders as providers,
  providerModelSync as sync,
  workspaceCredentials as credentials,
  authors,
  models,
} from "../db/schema/gateway";
import { discoverModels, discoveryCredential, listingAdapters, ListingError } from "./discovery";
import { applyListing, catalogueMatcher, enrichListing } from "./model-matching";
import {
  invalidateGatewayConfiguration,
  requireWorkspaceProvider,
  writeProviderSnapshot,
} from "./providers";

const day = 86400000;
const target = [sync.workspaceId, sync.slug];
export const syncJob = "gateway:sync-provider";
export const syncPayload = z.object({ workspaceId: z.string(), slug: z.string() });
defineJobType(syncJob, syncPayload);
export function createSyncHandler(resolve: () => Promise<GatewayDeps>) {
  return async ({ workspaceId, slug }: z.infer<typeof syncPayload>) => {
    await syncProviderModels(await resolve(), workspaceId, slug);
  };
}

/** Call with the provider locked. Both suppression and availability survive failed attempts. */
export async function setSuppression(
  db: Database,
  workspaceId: string,
  slug: string,
  ids: string[],
  suppress: boolean,
) {
  if (!ids.length) return;
  const [state] = await db
    .select({ ids: sync.suppressedIds })
    .from(sync)
    .where(and(eq(sync.workspaceId, workspaceId), eq(sync.slug, slug)));
  if (!state && !suppress) return;
  const next = new Set(state?.ids);
  for (const id of ids) {
    if (suppress) next.add(id);
    else next.delete(id);
  }
  const suppressedIds = [...next];
  await db
    .insert(sync)
    .values({ workspaceId, slug, suppressedIds })
    .onConflictDoUpdate({ target, set: { suppressedIds } });
}

/** Fetch outside the write lock. Only the latest completed attempt against the same connection can commit. */
export async function syncProviderModels(deps: GatewayDeps, workspaceId: string, slug: string) {
  const db = deps.store.db;
  const [workspace] = await db
    .select({ id: workspaces.id, ownerId: workspaces.ownerId })
    .from(workspaces)
    .where(and(eq(workspaces.id, workspaceId), isNull(workspaces.archivedAt)));
  if (!workspace) return;
  const [provider] = await db
    .select()
    .from(providers)
    .where(
      and(
        eq(providers.workspaceId, workspaceId),
        eq(providers.slug, slug),
        isNull(providers.deletedAt),
      ),
    );
  if (!provider?.enabled || !listingAdapters.includes(provider.snapshot.npm)) return;
  const credential = await discoveryCredential(deps, workspaceId, provider.snapshot);
  if (!credential) return;
  const started = new Date();
  let listing: DiscoveredModel[] | undefined;
  let failure: ListingError | undefined;
  try {
    const result = await discoverModels(provider.snapshot, credential.key);
    if (result === "unsupported") return;
    listing = await enrichListing(provider.snapshot, result);
  } catch (error) {
    failure = error instanceof ListingError ? error : new ListingError();
  }
  try {
    await db.transaction(async (tx) => {
      const row = await requireWorkspaceProvider(tx, workspaceId, slug, { lock: true });
      if (
        !row.enabled ||
        row.snapshot.npm !== provider.snapshot.npm ||
        row.snapshot.api !== provider.snapshot.api ||
        row.snapshot.catalogue_provider !== provider.snapshot.catalogue_provider
      )
        return;
      const [active] = await tx
        .select({ id: credentials.id })
        .from(credentials)
        .where(and(eq(credentials.id, credential.id), eq(credentials.enabled, true)));
      if (!active) return;
      const [state] = await tx
        .select()
        .from(sync)
        .where(and(eq(sync.workspaceId, workspaceId), eq(sync.slug, slug)));
      if (state?.lastAttemptAt && state.lastAttemptAt > started) return;
      const now = new Date();
      if (listing) {
        const catalogue = await tx
          .select({ slug: models.slug, author: authors.slug })
          .from(models)
          .innerJoin(authors, eq(models.authorId, authors.id));
        const offers = applyListing(
          row.snapshot,
          listing,
          state?.suppressedIds ?? [],
          catalogueMatcher(catalogue),
        );
        if (offers.length <= MAX_PROVIDER_MODELS) {
          await writeProviderSnapshot(tx, row, offers);
          const success = {
            lastAttemptAt: started,
            lastSyncedAt: now,
            nextSyncAt: new Date(+now + day),
            failures: 0,
            lastError: null,
            lastListing: listing,
            assigned: offers.length - row.snapshot.models.length,
          };
          await tx
            .insert(sync)
            .values({ workspaceId, slug, ...success })
            .onConflictDoUpdate({ target, set: success });
          return;
        }
      }
      const failures = (state?.failures ?? 0) + 1;
      const error = {
        lastAttemptAt: started,
        failures,
        nextSyncAt: new Date(+now + day * Math.min(7, 2 ** failures)),
        ...(listing ? { lastListing: listing } : {}),
        lastError: {
          at: +now,
          status: failure?.status,
          message: failure?.message ?? "Provider model limit exceeded.",
        },
      };
      await tx
        .insert(sync)
        .values({ workspaceId, slug, ...error })
        .onConflictDoUpdate({ target, set: error });
    });
  } catch (error) {
    // Deleted mid-sync: nothing to commit or invalidate.
    if (error instanceof TRPCError && error.code === "NOT_FOUND") return;
    throw error;
  }
  await invalidateGatewayConfiguration({ db, kv: deps.kv }, workspace);
}

/** Lock providers in the same order as snapshot writers and lease before making network calls. */
export async function claimDueProviders(db: Database, now: Date) {
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({ workspaceId: providers.workspaceId, slug: providers.slug })
      .from(providers)
      .innerJoin(workspaces, eq(workspaces.id, providers.workspaceId))
      .leftJoin(
        sync,
        and(eq(sync.workspaceId, providers.workspaceId), eq(sync.slug, providers.slug)),
      )
      .where(
        and(
          isNull(workspaces.archivedAt),
          isNull(providers.deletedAt),
          eq(providers.enabled, true),
          inArray(sql`${providers.snapshot}->>'npm'`, listingAdapters),
          or(isNull(sync.nextSyncAt), lte(sync.nextSyncAt, now)),
          exists(
            tx
              .select({ id: credentials.id })
              .from(credentials)
              .where(
                and(
                  eq(credentials.workspaceId, providers.workspaceId),
                  eq(credentials.provider, providers.slug),
                  eq(credentials.enabled, true),
                ),
              ),
          ),
        ),
      )
      .orderBy(sql`coalesce(${sync.nextSyncAt},${providers.createdAt})`, providers.id)
      .limit(5)
      .for("update", { of: providers, skipLocked: true });
    const nextSyncAt = new Date(+now + 300000);
    if (!rows.length) return [];
    return tx
      .insert(sync)
      .values(rows.map((row) => ({ ...row, nextSyncAt })))
      .onConflictDoUpdate({ target, set: { nextSyncAt }, setWhere: lte(sync.nextSyncAt, now) })
      .returning({ workspaceId: sync.workspaceId, slug: sync.slug });
  });
}
export async function runModelSync(deps: GatewayDeps) {
  const due = await claimDueProviders(deps.store.db, new Date());
  await Promise.all(due.map((row) => syncProviderModels(deps, row.workspaceId, row.slug)));
  return { claimed: due.length };
}
