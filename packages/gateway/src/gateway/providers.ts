import {
  MAX_PROVIDER_MODELS,
  RADIUM_LOCAL_AI_NPM,
  type ProviderModel,
  type ProviderSnapshot,
  normalizeProviderSnapshot,
} from "contracts/gateway/provider";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, isNull } from "drizzle-orm";

import { type WorkspaceProviderRow, workspaceProviders } from "../db/schema/gateway";
import { invalidate } from "platform/live/invalidations";
import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import { workspaceAudience } from "platform/workspaces/access";
import { settingsKey } from "platform/workspaces/settings";

/** Upper bound on configured providers per workspace; keeps listings and routing reads bounded. */
export const MAX_WORKSPACE_PROVIDERS = 200;

/** A configured (not tombstoned) provider as the owner's settings screens see it. */
export type WorkspaceProviderView = ProviderSnapshot & {
  id: string;
  createdAt: number;
  enabled: boolean;
};

export function workspaceProviderView(row: WorkspaceProviderRow): WorkspaceProviderView {
  return {
    ...row.snapshot,
    id: row.id,
    createdAt: row.createdAt.getTime(),
    enabled: row.enabled,
  };
}

/** Configured providers of a workspace in configuration order, tombstones excluded. */
export async function listWorkspaceProviders(
  db: Database,
  workspaceId: string,
): Promise<WorkspaceProviderRow[]> {
  return await db
    .select()
    .from(workspaceProviders)
    .where(
      and(eq(workspaceProviders.workspaceId, workspaceId), isNull(workspaceProviders.deletedAt)),
    )
    .orderBy(asc(workspaceProviders.createdAt), asc(workspaceProviders.id))
    .limit(MAX_WORKSPACE_PROVIDERS);
}

/**
 * A configured provider of the workspace, for owner mutations. `lock` takes a row lock so
 * read-modify-write changes of the snapshot (add/remove models, tiers) serialize; pass a
 * transaction then. Fails with `NOT_FOUND` for unknown and tombstoned providers alike.
 */
export async function requireWorkspaceProvider(
  db: Database,
  workspaceId: string,
  slug: string,
  options: { lock?: boolean } = {},
): Promise<WorkspaceProviderRow> {
  const query = db
    .select()
    .from(workspaceProviders)
    .where(
      and(
        eq(workspaceProviders.workspaceId, workspaceId),
        eq(workspaceProviders.slug, slug),
        isNull(workspaceProviders.deletedAt),
      ),
    )
    .limit(1);
  const [row] = options.lock ? await query.for("update") : await query;

  if (!row) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: `Provider ${slug} is not configured for this workspace.`,
    });
  }
  return row;
}

/**
 * Store a changed snapshot. Every writer goes through here so stored snapshots always carry
 * normalized service tiers and readers never normalize on the hot path.
 */
export async function writeProviderSnapshot(
  db: Database,
  row: WorkspaceProviderRow,
  models: ProviderModel[],
): Promise<void> {
  await db
    .update(workspaceProviders)
    .set({ snapshot: normalizeProviderSnapshot({ ...row.snapshot, models }) })
    .where(eq(workspaceProviders.id, row.id));
}

/**
 * After a committed change of providers, credentials or models: the owner refetches Gateway
 * configuration, and everyone in the workspace refetches the routable model list and the
 * workspace defaults (a default model that stopped being routable reads as unset).
 */
export async function invalidateGatewayConfiguration(
  deps: { db: Database; kv: Kv },
  workspace: { id: string; ownerId: string },
): Promise<void> {
  await invalidate(deps.kv, await workspaceAudience(deps.db, workspace), [
    { path: ["gateway"], input: { workspace: workspace.id } },
    settingsKey(workspace.id),
  ]);
}

/** Update access by catalogue slug, independent of upstream availability and owner removal. Caller holds the provider lock. */
export async function writeModelAccess(
  db: Database,
  row: WorkspaceProviderRow,
  model: string,
  enabled: boolean,
  offer?: ProviderModel,
) {
  const disabled = new Set(row.snapshot.disabled_models);
  if (enabled) disabled.delete(model);
  else disabled.add(model);
  const models = row.snapshot.models;
  if (offer) {
    if (
      !enabled ||
      offer.model !== model ||
      offer.endpoint !== undefined ||
      row.snapshot.npm === RADIUM_LOCAL_AI_NPM
    )
      throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid provider offer." });
    if (models.some((current) => current.model === model))
      throw new TRPCError({
        code: "CONFLICT",
        message: "This provider already offers the model. Reopen the wizard to review it.",
      });
    if (models.length >= MAX_PROVIDER_MODELS)
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Model limit reached." });
  }
  const snapshot = { ...row.snapshot, disabled_models: [...disabled] };
  await writeProviderSnapshot(db, { ...row, snapshot }, offer ? [...models, offer] : models);
}
