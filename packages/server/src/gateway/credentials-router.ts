import { TRPCError } from "@trpc/server";
import { credentialBudgetSchema } from "contracts/limits/meters";
import { routingPrioritySchema, routingWeightSchema } from "contracts/routing/settings";
import { and, asc, eq, isNull } from "drizzle-orm";
import { z } from "zod";

import { workspaceCredentials, workspaceProviders } from "platform/db/schema/gateway";
import { router } from "platform/trpc/init";
import { ownedWorkspaceProcedure } from "platform/workspaces/procedures";
import {
  assertRequiredCredentials,
  credentialDisplayName,
  insertCredential,
  maskCredentialValues,
  removeCredential,
  writeCredentialValues,
} from "./credentials";
import { invalidateGatewayConfiguration, requireWorkspaceProvider } from "./providers";

/** Trimmed owner label; empty clears it. */
const labelSchema = z
  .string()
  .trim()
  .max(64, "Credential labels must be at most 64 characters.")
  .transform((label) => label || null);

/** One value per provider environment variable. */
const valuesSchema = z
  .record(z.string().min(1).max(128), z.string().max(16_384))
  .refine((values) => Object.keys(values).length <= 16, "At most 16 credential values.");

const credentialIdInput = z.object({ credential: z.string().min(1).max(64) });

const credentialViewSchema = z.object({
  id: z.string(),
  provider: z.string(),
  /** Owner label, else the first masked value. */
  name: z.string(),
  label: z.string().nullable(),
  /** Masked values only; secrets are write-only. */
  preview: z.record(z.string(), z.string()),
  enabled: z.boolean(),
  priority: z.number(),
  weight: z.number(),
  budget: credentialBudgetSchema.nullable(),
  limitKeyPreview: z.string().nullable(),
  /** Epoch ms. */
  createdAt: z.number(),
});

/**
 * Owner management of provider credential pools. Values go to Secret Store and never come back;
 * rows keep masked previews and routing placement. OAuth accounts are added and replaced through
 * their login flow (`src/subscriptions/`), not here.
 */
export const credentialsRouter = router({
  /** Every credential of configured providers, by provider configuration then creation order. */
  list: ownedWorkspaceProcedure.output(z.array(credentialViewSchema)).query(async ({ ctx }) => {
    const rows = await ctx.db
      .select({ credential: workspaceCredentials })
      .from(workspaceCredentials)
      .innerJoin(
        workspaceProviders,
        and(
          eq(workspaceProviders.workspaceId, workspaceCredentials.workspaceId),
          eq(workspaceProviders.slug, workspaceCredentials.provider),
          isNull(workspaceProviders.deletedAt),
        ),
      )
      .where(eq(workspaceCredentials.workspaceId, ctx.workspace.id))
      .orderBy(
        asc(workspaceProviders.createdAt),
        asc(workspaceProviders.id),
        asc(workspaceCredentials.createdAt),
        asc(workspaceCredentials.id),
      );

    return rows.map(({ credential }) => ({
      id: credential.id,
      provider: credential.provider,
      name: credentialDisplayName(credential),
      label: credential.label,
      preview: credential.preview,
      enabled: credential.enabled,
      priority: credential.priority,
      weight: credential.weight,
      budget: credential.budget,
      limitKeyPreview: credential.limitKeyPreview,
      createdAt: credential.createdAt.getTime(),
    }));
  }),

  /** Add an API-key credential to a provider's pool. Owner only. */
  create: ownedWorkspaceProcedure
    .input(
      z.object({
        provider: z.string().min(1).max(128),
        label: labelSchema.optional(),
        priority: routingPrioritySchema.optional(),
        weight: routingWeightSchema.optional(),
        values: valuesSchema,
      }),
    )
    .output(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const row = await ctx.db.transaction(async (tx) => {
        const provider = await requireWorkspaceProvider(tx, ctx.workspace.id, input.provider, {
          lock: true,
        });
        if (provider.snapshot.credential_type === "oauth") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `Connect ${provider.snapshot.name} accounts through its login flow.`,
          });
        }
        assertRequiredCredentials(provider.snapshot.env, input.values);

        return await insertCredential(
          { db: tx, secrets: ctx.secrets },
          {
            workspaceId: ctx.workspace.id,
            provider: input.provider,
            values: input.values,
            preview: maskCredentialValues(input.values),
            label: input.label,
            priority: input.priority,
            weight: input.weight,
          },
        );
      });

      await invalidateGatewayConfiguration(ctx, ctx.workspace);
      return { id: row.id };
    }),

  /**
   * Rename, enable/disable, re-rank, or replace the values of one credential. Omitted fields are
   * unchanged. Replacing values needs every provider variable and is refused for OAuth accounts.
   */
  update: ownedWorkspaceProcedure
    .input(
      credentialIdInput.extend({
        label: labelSchema.optional(),
        enabled: z.boolean().optional(),
        priority: routingPrioritySchema.optional(),
        weight: routingWeightSchema.optional(),
        values: valuesSchema.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await ctx.db.transaction(async (tx) => {
        const [credential] = await tx
          .select()
          .from(workspaceCredentials)
          .where(
            and(
              eq(workspaceCredentials.id, input.credential),
              eq(workspaceCredentials.workspaceId, ctx.workspace.id),
            ),
          )
          .for("update");
        if (!credential)
          throw new TRPCError({ code: "NOT_FOUND", message: "Credential not found." });
        const provider = await requireWorkspaceProvider(tx, ctx.workspace.id, credential.provider);

        let preview: Record<string, string> | undefined;
        if (input.values !== undefined) {
          if (provider.snapshot.credential_type === "oauth") {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `Reconnect ${provider.snapshot.name} accounts through its login flow.`,
            });
          }
          assertRequiredCredentials(provider.snapshot.env, input.values);
          preview = maskCredentialValues(input.values);
          await writeCredentialValues(
            { db: tx, secrets: ctx.secrets },
            credential,
            input.values,
            preview,
          );
        }

        const patch = {
          label: input.label,
          enabled: input.enabled,
          priority: input.priority,
          weight: input.weight,
          preview,
        };
        if (Object.values(patch).every((value) => value === undefined)) return;
        await tx
          .update(workspaceCredentials)
          .set(patch)
          .where(eq(workspaceCredentials.id, credential.id));
      });

      await invalidateGatewayConfiguration(ctx, ctx.workspace);
    }),

  /** Remove one credential (ending its OAuth session upstream). Owner only. */
  remove: ownedWorkspaceProcedure.input(credentialIdInput).mutation(async ({ ctx, input }) => {
    await ctx.db.transaction(async (tx) => {
      const [credential] = await tx
        .select()
        .from(workspaceCredentials)
        .where(
          and(
            eq(workspaceCredentials.id, input.credential),
            eq(workspaceCredentials.workspaceId, ctx.workspace.id),
          ),
        )
        .for("update");
      if (!credential) throw new TRPCError({ code: "NOT_FOUND", message: "Credential not found." });
      const provider = await requireWorkspaceProvider(tx, ctx.workspace.id, credential.provider);
      await removeCredential({ db: tx, secrets: ctx.secrets }, provider.snapshot, credential);
    });

    await invalidateGatewayConfiguration(ctx, ctx.workspace);
  }),
});
