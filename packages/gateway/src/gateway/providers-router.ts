import { discoveredModelSchema } from "contracts/gateway/discovery";
import { enqueue, wakeJobRunners } from "platform/jobs/enqueue";
import { ensureGlobalModels, ownerProviders } from "./catalogue";
import { syncJob, setSuppression } from "./model-sync";
import { listingAdapters } from "./discovery";
import { providerApiUrl } from "./media";
import { TRPCError } from "@trpc/server";
import { importModelSchema } from "contracts/gateway/models";
import {
  localAiOfferKey,
  MAX_PROVIDER_MODELS,
  normalizeProviderSnapshot,
  providerInfoSchema,
  providerSnapshotSchema,
  RADIUM_LOCAL_AI_NPM,
  RADIUM_LOCAL_AI_SLUG,
  serviceTierSchema,
  type ProviderModel,
} from "contracts/gateway/provider";
import { and, count, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import { newId } from "platform/db/id";
import { providerModelSync, workspaceProviders, workspaceModels } from "../db/schema/gateway";
import { workspaces } from "platform/db/schema/workspaces";

import { router } from "platform/trpc/init";
import { ownedWorkspaceProcedure } from "platform/workspaces/procedures";
import { providerCredentialRows, removeCredential } from "./credentials";
import {
  invalidateGatewayConfiguration,
  MAX_WORKSPACE_PROVIDERS,
  requireWorkspaceProvider,
  writeProviderSnapshot,
  writeModelAccess,
} from "./providers";

/** Models per import or add call; bounded like the snapshot itself. */
const importModelsSchema = z.array(importModelSchema).max(MAX_PROVIDER_MODELS);

/**
 * Offer endpoints belong to the Radium Local AI provider alone: its offers each name the
 * engine endpoint serving them, while every other provider's snapshot-level `api` names its
 * one endpoint. An endpoint stored anywhere else could never be reached, so refuse it (and
 * refuse a local offer that lacks one) instead of storing an unreachable offer.
 */
/** Validate a stored endpoint URL before it can be fetched with workspace credentials. */
function assertApiUrl(npm: string, api: string): void {
  try {
    providerApiUrl(api, npm);
  } catch (error) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: error instanceof Error ? error.message : "Provider api URL is invalid.",
    });
  }
}

function assertOfferEndpoints(npm: string, models: ProviderModel[]): void {
  for (const model of models) {
    if (npm === RADIUM_LOCAL_AI_NPM) {
      if (!model.endpoint) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Radium Local AI offer ${model.model} requires the endpoint of the engine serving it.`,
        });
      }
      assertApiUrl(npm, model.endpoint);
    } else if (model.endpoint) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Offer endpoints belong to the Radium Local AI provider only (${model.model} names an endpoint).`,
      });
    }
  }
}

const providerSlugInput = z.object({ slug: providerInfoSchema.shape.slug });

const workspaceProviderViewSchema = providerSnapshotSchema.extend({
  sync: z.object({
    supported: z.boolean(),
    connected: z.boolean(),
    lastSyncedAt: z.number().optional(),
    lastAttemptAt: z.number().optional(),
    nextSyncAt: z.number().optional(),
    lastError: z
      .object({ message: z.string(), status: z.number().optional(), at: z.number() })
      .nullable(),
    assigned: z.number(),
    suppressedIds: z.array(z.string()),
    candidates: z.array(discoveredModelSchema),
  }),
  id: z.string(),
  /** Epoch ms. */
  createdAt: z.number(),
  enabled: z.boolean(),
});

/**
 * Owner configuration of the workspace's providers: each is a workspace-local snapshot (endpoint,
 * adapter, offered models and pricing). Global model identity rows are created on demand and
 * never replaced.
 */
export const providersRouter = router({
  syncModels: ownedWorkspaceProcedure
    .input(providerSlugInput)
    .mutation(async ({ ctx, input: { slug } }) => {
      const workspaceId = ctx.workspace.id;
      const result = await ctx.db.transaction(async (tx) => {
        const row = await requireWorkspaceProvider(tx, workspaceId, slug, { lock: true });
        if (!row.enabled) return "disabled" as const;
        if (!listingAdapters.includes(row.snapshot.npm)) return "unsupported" as const;
        if (!(await providerCredentialRows(tx, workspaceId, slug)).some((c) => c.enabled))
          return "disconnected" as const;
        const id = await enqueue(tx, {
          type: syncJob,
          payload: { workspaceId, slug },
          dedupeKey: `${syncJob}:${workspaceId}:${slug}`,
        });
        return id ? ("queued" as const) : ("pending" as const);
      });
      if (result === "queued") await wakeJobRunners(ctx.bus);
      return result;
    }),
  /** An owner can exclude a provider before its first listing includes this model. */
  setModelEnabled: ownedWorkspaceProcedure
    .input(providerSlugInput.extend({ model: z.string().min(1).max(256), enabled: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const workspaceId = ctx.workspace.id;
      await ctx.db.transaction(async (tx) => {
        const row = await requireWorkspaceProvider(tx, workspaceId, input.slug, { lock: true });
        if (!row.snapshot.models.some((offer) => offer.model === input.model)) {
          const [registered] = await tx
            .select()
            .from(workspaceModels)
            .where(
              and(
                eq(workspaceModels.workspaceId, workspaceId),
                eq(workspaceModels.modelSlug, input.model),
              ),
            );
          if (!registered)
            throw new TRPCError({ code: "NOT_FOUND", message: "Workspace model not found." });
        }
        await writeModelAccess(tx, row, input.model, input.enabled);
      });
      await invalidateGatewayConfiguration(ctx, ctx.workspace);
    }),
  setModelAutoManaged: ownedWorkspaceProcedure
    .input(
      providerSlugInput.extend({
        upstreamId: discoveredModelSchema.shape.upstreamId,
        autoManaged: z.boolean(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await ctx.db.transaction(async (tx) => {
        await requireWorkspaceProvider(tx, ctx.workspace.id, input.slug, { lock: true });
        await setSuppression(
          tx,
          ctx.workspace.id,
          input.slug,
          [input.upstreamId],
          !input.autoManaged,
        );
      });
      await invalidateGatewayConfiguration(ctx, ctx.workspace);
    }),
  /** Configured providers in configuration order, tombstones excluded. Owner only. */
  list: ownedWorkspaceProcedure
    .output(z.array(workspaceProviderViewSchema))
    .query(async ({ ctx }) => {
      return ownerProviders(ctx.db, ctx.workspace.id);
    }),

  /**
   * Store (or replace) a provider snapshot with its models. Importing a removed provider
   * configures it again, without the credentials removal deleted. Fails with
   * `PRECONDITION_FAILED` at the provider cap.
   */
  import: ownedWorkspaceProcedure
    .input(
      z.object({
        provider: providerInfoSchema.extend({ enabled: z.boolean().optional() }),
        models: importModelsSchema,
      }),
    )
    .output(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const { enabled, ...info } = input.provider;
      if (info.npm === "@ai-sdk/openai-compatible" && !info.api) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "OpenAI-compatible providers require an api base URL.",
        });
      }
      if (info.api) assertApiUrl(info.npm, info.api);
      if (info.npm === RADIUM_LOCAL_AI_NPM && info.slug !== RADIUM_LOCAL_AI_SLUG) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `The Radium Local AI provider always uses the slug ${RADIUM_LOCAL_AI_SLUG}: one local provider per workspace.`,
        });
      }
      assertOfferEndpoints(
        info.npm,
        input.models.map((entry) => entry.provider),
      );
      const snapshot = normalizeProviderSnapshot({
        ...info,
        models: input.models.map((entry) => entry.provider),
      });

      const id = await ctx.db.transaction(async (tx) => {
        // The workspace row lock serializes imports against the provider cap.
        await tx
          .select({ id: workspaces.id })
          .from(workspaces)
          .where(eq(workspaces.id, ctx.workspace.id))
          .for("update");
        const [{ configured } = { configured: 0 }] = await tx
          .select({ configured: count() })
          .from(workspaceProviders)
          .where(
            and(
              eq(workspaceProviders.workspaceId, ctx.workspace.id),
              isNull(workspaceProviders.deletedAt),
              sql`${workspaceProviders.slug} <> ${info.slug}`,
            ),
          );
        if (configured >= MAX_WORKSPACE_PROVIDERS) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Provider limit reached." });
        }

        await ensureGlobalModels(tx, ctx.workspace.id, input.models);
        const [row] = await tx
          .insert(workspaceProviders)
          .values({
            id: newId(),
            workspaceId: ctx.workspace.id,
            slug: info.slug,
            enabled: enabled ?? true,
            snapshot,
          })
          .onConflictDoUpdate({
            target: [workspaceProviders.workspaceId, workspaceProviders.slug],
            set: { snapshot, enabled: enabled ?? true, deletedAt: null },
          })
          .returning({ id: workspaceProviders.id });
        return row!.id;
      });

      await invalidateGatewayConfiguration(ctx, ctx.workspace);
      return { id };
    }),

  /** Enable or disable routing to a provider. Owner only. */
  setEnabled: ownedWorkspaceProcedure
    .input(providerSlugInput.extend({ enabled: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const row = await requireWorkspaceProvider(ctx.db, ctx.workspace.id, input.slug);
      await ctx.db
        .update(workspaceProviders)
        .set({ enabled: input.enabled })
        .where(eq(workspaceProviders.id, row.id));
      await invalidateGatewayConfiguration(ctx, ctx.workspace);
    }),

  /** Merge models into a provider's snapshot (same slug replaces the offer). Owner only. */
  addModels: ownedWorkspaceProcedure
    .input(
      providerSlugInput.extend({
        models: importModelsSchema.min(1),
        autoManaged: z.boolean().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await ctx.db.transaction(async (tx) => {
        const row = await requireWorkspaceProvider(tx, ctx.workspace.id, input.slug, {
          lock: true,
        });
        assertOfferEndpoints(
          row.snapshot.npm,
          input.models.map((entry) => entry.provider),
        );
        await ensureGlobalModels(tx, ctx.workspace.id, input.models);

        await setSuppression(
          tx,
          ctx.workspace.id,
          input.slug,
          input.models.map(({ provider }) => provider.upstream_model_id ?? provider.model),
          input.autoManaged === false,
        );
        // Ordinary providers merge by catalogue model; the Radium Local AI provider merges
        // by offer identity, so sibling offers of one model from different engines coexist
        // and re-registering one offer replaces only itself.
        const local = row.snapshot.npm === RADIUM_LOCAL_AI_NPM;
        const byModel = new Map(
          row.snapshot.models.map((model) => [
            local ? `${model.model}::${localAiOfferKey(model)}` : model.model,
            model,
          ]),
        );
        for (const entry of input.models) {
          byModel.set(
            local
              ? `${entry.provider.model}::${localAiOfferKey(entry.provider)}`
              : entry.provider.model,
            entry.provider,
          );
        }
        const merged = [...byModel.values()];
        if (merged.length > MAX_PROVIDER_MODELS) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Model limit reached." });
        }
        await writeProviderSnapshot(tx, row, merged);
      });
      await invalidateGatewayConfiguration(ctx, ctx.workspace);
    }),

  /**
   * Replace one model's service tiers; the `default` tier's pricing becomes the model's base
   * pricing. Owner only.
   */
  setModelServiceTiers: ownedWorkspaceProcedure
    .input(
      providerSlugInput.extend({
        model: z.string().min(1).max(256),
        serviceTiers: z.array(serviceTierSchema).max(32),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await ctx.db.transaction(async (tx) => {
        const row = await requireWorkspaceProvider(tx, ctx.workspace.id, input.slug, {
          lock: true,
        });
        if (!row.snapshot.models.some((model) => model.model === input.model)) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Provider model not found." });
        }
        const updated = row.snapshot.models.map((model) => {
          if (model.model !== input.model) return model;
          const pricing =
            input.serviceTiers.find((tier) => tier.id === "default")?.pricing ?? model.pricing;
          return { ...model, pricing, service_tiers: input.serviceTiers };
        });
        await writeProviderSnapshot(tx, row, updated);
      });
      await invalidateGatewayConfiguration(ctx, ctx.workspace);
    }),

  /**
   * Stop offering one model through this provider. The global model row stays: other providers
   * and usage history reference it. Owner only.
   */
  removeModel: ownedWorkspaceProcedure
    .input(providerSlugInput.extend({ model: z.string().min(1).max(256) }))
    .mutation(async ({ ctx, input }) => {
      await ctx.db.transaction(async (tx) => {
        const row = await requireWorkspaceProvider(tx, ctx.workspace.id, input.slug, {
          lock: true,
        });
        await setSuppression(
          tx,
          ctx.workspace.id,
          input.slug,
          row.snapshot.models
            .filter((m) => m.model === input.model)
            .map((m) => m.upstream_model_id ?? m.model),
          true,
        );
        await writeProviderSnapshot(
          tx,
          row,
          row.snapshot.models.filter((model) => model.model !== input.model),
        );
      });
      await invalidateGatewayConfiguration(ctx, ctx.workspace);
    }),

  /**
   * Tombstone the provider and remove every credential of it (ending OAuth sessions), in one
   * transaction. Usage history keeps the provider slug. Owner only.
   */
  remove: ownedWorkspaceProcedure.input(providerSlugInput).mutation(async ({ ctx, input }) => {
    await ctx.db.transaction(async (tx) => {
      const row = await requireWorkspaceProvider(tx, ctx.workspace.id, input.slug, { lock: true });
      await tx
        .delete(providerModelSync)
        .where(
          and(
            eq(providerModelSync.workspaceId, ctx.workspace.id),
            eq(providerModelSync.slug, input.slug),
          ),
        );
      const deps = { db: tx, secrets: ctx.secrets };
      for (const credential of await providerCredentialRows(tx, ctx.workspace.id, input.slug)) {
        await removeCredential(deps, row.snapshot, credential);
      }
      await tx
        .update(workspaceProviders)
        .set({ enabled: false, deletedAt: new Date() })
        .where(eq(workspaceProviders.id, row.id));
    });
    await invalidateGatewayConfiguration(ctx, ctx.workspace);
  }),
});
