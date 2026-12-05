import { TRPCError } from "@trpc/server";
import {
  cooldownReasonSchema,
  providerRoutingSchema,
  routingPrioritySchema,
  routingSettingsSchema,
  routingWeightSchema,
  DEFAULT_PROVIDER_ROUTING,
} from "contracts/routing/settings";
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";

import { workspaceCredentials, workspaceProviders } from "platform/db/schema/gateway";
import { invalidate } from "platform/live/invalidations";
import { router } from "platform/trpc/init";
import { ownedWorkspaceProcedure } from "platform/workspaces/procedures";
import { writeWorkspaceSettings } from "platform/workspaces/settings";
import { credentialDisplayName, MAX_PROVIDER_CREDENTIALS } from "./credentials";
import { listWorkspaceProviders, requireWorkspaceProvider } from "./providers";
import { listCooldowns, resetCooldowns, routingConfigurationKey } from "./routing/state";

const providerSlugInput = z.string().min(1).max(128);

const configurationSchema = z.object({
  settings: routingSettingsSchema,
  providers: z.array(
    z.object({
      slug: z.string(),
      name: z.string(),
      enabled: z.boolean(),
      /** In creation order, with their effective placement. */
      credentials: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          enabled: z.boolean(),
          priority: z.number(),
          weight: z.number(),
        }),
      ),
      routing: providerRoutingSchema,
    }),
  ),
  /**
   * Stored cooldowns, active and recently ended; clients compare `nextRetryAt` (epoch ms) with
   * their clock to show the active ones.
   */
  cooldowns: z.array(
    z.object({
      /** Opaque id for `resetCooldown`. */
      id: z.string(),
      provider: z.string(),
      credential: z.string(),
      /** Absent once the credential was removed. */
      credentialName: z.string().optional(),
      /** Empty for a credential-wide cooldown. */
      model: z.string(),
      reason: cooldownReasonSchema,
      nextRetryAt: z.number(),
      backoffLevel: z.number(),
      status: z.number().optional(),
      message: z.string().optional(),
    }),
  ),
});

/**
 * Owner routing configuration (`gateway.routing.*`, port of Convex `routing.getConfiguration`,
 * `setSettings`, `setProviderRouting`, `resetCooldown`). Routing reveals credential health and
 * upstream error messages, so every procedure is owner-only.
 */
export const routingRouter = router({
  /** Effective settings, per-provider overrides with their credentials, and cooldown records. */
  configuration: ownedWorkspaceProcedure.output(configurationSchema).query(async ({ ctx }) => {
    const workspaceId = ctx.workspace.id;
    const [providers, credentials, cooldowns] = await Promise.all([
      listWorkspaceProviders(ctx.db, workspaceId),
      ctx.db
        .select({
          id: workspaceCredentials.id,
          provider: workspaceCredentials.provider,
          label: workspaceCredentials.label,
          preview: workspaceCredentials.preview,
          enabled: workspaceCredentials.enabled,
          priority: workspaceCredentials.priority,
          weight: workspaceCredentials.weight,
        })
        .from(workspaceCredentials)
        .where(eq(workspaceCredentials.workspaceId, workspaceId))
        .orderBy(asc(workspaceCredentials.createdAt), asc(workspaceCredentials.id)),
      listCooldowns(ctx.kv, workspaceId),
    ]);
    const credentialById = new Map(credentials.map((credential) => [credential.id, credential]));

    return {
      settings: ctx.workspace.settings.routing,
      providers: providers.map((provider) => ({
        slug: provider.slug,
        name: provider.snapshot.name,
        enabled: provider.enabled,
        credentials: credentials
          .filter((credential) => credential.provider === provider.slug)
          .map((credential) => ({
            id: credential.id,
            name: credentialDisplayName(credential),
            enabled: credential.enabled,
            priority: credential.priority,
            weight: credential.weight,
          })),
        routing: provider.routing ?? DEFAULT_PROVIDER_ROUTING,
      })),
      cooldowns: cooldowns.map((cooldown) => {
        const credential = credentialById.get(cooldown.credential);
        return {
          id: cooldown.id,
          provider: cooldown.provider,
          credential: cooldown.credential,
          ...(credential ? { credentialName: credentialDisplayName(credential) } : {}),
          model: cooldown.model,
          reason: cooldown.reason,
          nextRetryAt: cooldown.nextRetryAt,
          backoffLevel: cooldown.backoffLevel,
          ...(cooldown.status !== undefined ? { status: cooldown.status } : {}),
          ...(cooldown.message !== undefined ? { message: cooldown.message } : {}),
        };
      }),
    };
  }),

  /** Replace the workspace routing settings; out-of-range values are rejected, never clamped. */
  setSettings: ownedWorkspaceProcedure
    .input(z.object({ settings: routingSettingsSchema }))
    .output(z.null())
    .mutation(async ({ ctx, input }) => {
      await writeWorkspaceSettings(ctx.db, ctx.workspace.id, { routing: input.settings });
      await invalidate(
        ctx.kv,
        [ctx.workspace.ownerId],
        [routingConfigurationKey(ctx.workspace.id)],
      );
      return null;
    }),

  /**
   * Replace one provider's routing overrides and, optionally, the priority and weight of some of
   * its credentials, in one transaction. Every credential must belong to this workspace provider.
   */
  setProviderRouting: ownedWorkspaceProcedure
    .input(
      z.object({
        provider: providerSlugInput,
        routing: providerRoutingSchema,
        credentials: z
          .array(
            z.object({
              credential: z.string().min(1).max(64),
              priority: routingPrioritySchema,
              weight: routingWeightSchema,
            }),
          )
          .max(MAX_PROVIDER_CREDENTIALS)
          .optional(),
      }),
    )
    .output(z.null())
    .mutation(async ({ ctx, input }) => {
      const workspaceId = ctx.workspace.id;
      await ctx.db.transaction(async (tx) => {
        const provider = await requireWorkspaceProvider(tx, workspaceId, input.provider, {
          lock: true,
        });
        for (const placement of input.credentials ?? []) {
          const updated = await tx
            .update(workspaceCredentials)
            .set({ priority: placement.priority, weight: placement.weight })
            .where(
              and(
                eq(workspaceCredentials.id, placement.credential),
                eq(workspaceCredentials.workspaceId, workspaceId),
                eq(workspaceCredentials.provider, input.provider),
              ),
            )
            .returning({ id: workspaceCredentials.id });
          if (updated.length === 0) {
            throw new TRPCError({ code: "NOT_FOUND", message: "Credential not found." });
          }
        }
        await tx
          .update(workspaceProviders)
          .set({ routing: input.routing })
          .where(eq(workspaceProviders.id, provider.id));
      });
      // Placement also shows in the owner's credential lists.
      await invalidate(
        ctx.kv,
        [ctx.workspace.ownerId],
        [{ path: ["gateway"], input: { workspace: workspaceId } }],
      );
      return null;
    }),

  /**
   * Clear one cooldown, or every cooldown of the provider (all credentials and models) when
   * `cooldown` is omitted, resetting their backoff; mirrors CLIProxyAPI's quota reset.
   */
  resetCooldown: ownedWorkspaceProcedure
    .input(
      z.object({ provider: providerSlugInput, cooldown: z.string().min(1).max(1024).optional() }),
    )
    .output(z.null())
    .mutation(async ({ ctx, input }) => {
      await resetCooldowns(ctx.kv, ctx.workspace.id, input.provider, input.cooldown);
      await invalidate(
        ctx.kv,
        [ctx.workspace.ownerId],
        [routingConfigurationKey(ctx.workspace.id)],
      );
      return null;
    }),
});
