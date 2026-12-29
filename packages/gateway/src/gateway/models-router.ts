import { TRPCError } from "@trpc/server";
import {
  authorSchema,
  globalModelSchema,
  modelArchitectureSchema,
  modelDefaultParametersSchema,
  modelFeaturesSchema,
  modelTypeSchema,
} from "contracts/gateway/models";
import { discoveredModelSchema } from "contracts/gateway/discovery";
import { providerInfoSchema, providerModelSchema } from "contracts/gateway/provider";
import { z } from "zod";

import { eq } from "drizzle-orm";

import { invalidate } from "platform/live/invalidations";
import { ensureGlobalModels, registeredModels } from "./catalogue";
import { setSuppression } from "./model-sync";
import {
  invalidateGatewayConfiguration,
  MAX_WORKSPACE_PROVIDERS,
  requireWorkspaceProvider,
  writeModelAccess,
} from "./providers";
import { authors, models, providerModelSync } from "../db/schema/gateway";
import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import { router } from "platform/trpc/init";
import { workspaceAudience } from "platform/workspaces/access";
import { ownedWorkspaceProcedure, workspaceProcedure } from "platform/workspaces/procedures";
import { settingsKey, writeWorkspaceSettings } from "platform/workspaces/settings";
import { listRoutableModels, routableModelSlugs } from "./routable";

const availableModelSchema = z.object({
  slug: z.string(),
  name: z.string(),
  type: modelTypeSchema,
  description: z.string(),
  warning: z.string().nullable(),
  modelWeights: z.string().nullable(),
  /** Epoch ms. */
  launchDate: z.number(),
  reasoning: z.boolean(),
  features: modelFeaturesSchema,
  architecture: modelArchitectureSchema,
  defaultParameters: modelDefaultParametersSchema.nullable(),
  author: z.object({ slug: z.string(), name: z.string() }),
  /** Routable providers offering it, in configuration order, with their offer of the model. */
  providers: z.array(
    providerModelSchema.extend({
      /** Provider slug. */
      id: z.string(),
      name: z.string(),
      /** models.dev provider id for the logo. */
      logo: z.string(),
    }),
  ),
});

/** `null` clears the setting. */
const modelChoiceInput = z.object({ model: z.string().min(1).max(256).nullable() });

/**
 * Store the default, title, decisions title, or Rich UI repair model after checking the workspace
 * can route it now and its catalogue type fits the setting. A model that later stops being
 * routable is kept in storage and read as unset (`workspaces.settings`).
 */
async function writeModelSetting(
  ctx: { db: Database; kv: Kv },
  workspace: { id: string; ownerId: string },
  column: "defaultModel" | "titleModel" | "titleDecisionsModel" | "openUiRepairModel",
  requiredType: "chat" | "decisions",
  model: string | null,
) {
  if (model !== null && !(await routableModelSlugs(ctx.db, workspace.id, [model])).has(model)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Model ${model} is not available in this workspace.`,
    });
  }
  if (model !== null) {
    const [row] = await ctx.db
      .select({ type: models.type })
      .from(models)
      .where(eq(models.slug, model))
      .limit(1);
    if (row && row.type !== requiredType) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Model ${model} is not a ${requiredType} model.`,
      });
    }
  }
  await writeWorkspaceSettings(ctx.db, workspace.id, { [column]: model });
  await invalidate(ctx.kv, await workspaceAudience(ctx.db, workspace), [settingsKey(workspace.id)]);
}

/** One routable catalogue entry of a given type, in the member-facing picker shape. */
async function availableModelsOfType(
  ctx: { db: Database },
  workspaceId: string,
  type: "chat" | "decisions",
) {
  const routable = (await listRoutableModels(ctx.db, workspaceId)).filter(
    (entry) => entry.model.type === type,
  );
  return routable.map(({ model, author, providers }) => ({
    slug: model.slug,
    name: model.name,
    type: model.type,
    description: model.description,
    warning: model.warning,
    modelWeights: model.modelWeights,
    launchDate: model.launchDate.getTime(),
    reasoning: model.reasoning,
    features: model.features,
    architecture: model.architecture,
    defaultParameters: model.defaultParameters,
    author,
    providers: providers.map((provider) => {
      // Offer endpoints are host-local engine URLs: owner configuration detail, never
      // part of the member-facing model list.
      const { endpoint: _endpoint, ...offer } = provider.offer;
      return {
        ...offer,
        id: provider.slug,
        name: provider.name,
        logo: provider.logo,
      };
    }),
  }));
}

export const modelsRouter = router({
  /** Last successful server-side discovery, loaded only while an owner browses the wizard. */
  listings: ownedWorkspaceProcedure
    .output(z.array(z.object({ slug: z.string(), models: z.array(discoveredModelSchema) })))
    .query(async ({ ctx }) => {
      const rows = await ctx.db
        .select({ slug: providerModelSync.slug, models: providerModelSync.lastListing })
        .from(providerModelSync)
        .where(eq(providerModelSync.workspaceId, ctx.workspace.id));
      return rows.map((row) => ({
        ...row,
        models: row.models.filter((item) => item.lifecycle !== "retired"),
      }));
    }),
  register: ownedWorkspaceProcedure
    .input(
      z.object({
        model: globalModelSchema,
        providers: z
          .array(
            z.object({
              slug: providerInfoSchema.shape.slug,
              enabled: z.boolean(),
              offer: providerModelSchema.omit({ endpoint: true, availability: true }).optional(),
            }),
          )
          .max(MAX_WORKSPACE_PROVIDERS)
          .optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await ctx.db.transaction(async (tx) => {
        const workspaceId = ctx.workspace.id;
        const choices = input.providers ?? [];
        if (new Set(choices.map((choice) => choice.slug)).size !== choices.length)
          throw new TRPCError({ code: "BAD_REQUEST", message: "Choose each provider once." });
        // Lock connections consistently before inserting shared catalogue records, as addModels does.
        for (const choice of choices.sort((a, b) => a.slug.localeCompare(b.slug))) {
          const row = await requireWorkspaceProvider(tx, workspaceId, choice.slug, { lock: true });
          await writeModelAccess(tx, row, input.model.slug, choice.enabled, choice.offer);
          if (choice.offer)
            await setSuppression(
              tx,
              workspaceId,
              choice.slug,
              [choice.offer.upstream_model_id ?? input.model.slug],
              false,
            );
        }
        await ensureGlobalModels(tx, workspaceId, [{ global: input.model }]);
      });
      await invalidateGatewayConfiguration(ctx, ctx.workspace);
      return { slug: input.model.slug };
    }),
  authors: ownedWorkspaceProcedure
    .output(z.array(authorSchema))
    .query(({ ctx }) =>
      ctx.db.select({ name: authors.name, slug: authors.slug }).from(authors).orderBy(authors.name),
    ),
  registered: ownedWorkspaceProcedure
    .output(z.array(globalModelSchema.extend({ registered: z.boolean() })))
    .query(({ ctx }) => registeredModels(ctx.db, ctx.workspace.id)),
  /**
   * Chat models the workspace can route now (an enabled provider with an enabled credential
   * offers them), with their author and per-provider offers. Owner and members: the model
   * picker. Embedding- and decisions-type models are excluded; they serve only through their
   * own surfaces.
   */
  available: workspaceProcedure.output(z.array(availableModelSchema)).query(async ({ ctx }) => {
    return availableModelsOfType(ctx, ctx.workspace.id, "chat");
  }),

  /**
   * Decisions models the workspace can route now, for the decisions title-model picker.
   * Owner and members, like `available`.
   */
  availableDecisions: workspaceProcedure
    .output(z.array(availableModelSchema))
    .query(async ({ ctx }) => {
      return availableModelsOfType(ctx, ctx.workspace.id, "decisions");
    }),

  /** Model preselected for new chats; must be routable. Owner only. */
  setDefaultModel: ownedWorkspaceProcedure
    .input(modelChoiceInput)
    .mutation(async ({ ctx, input }) => {
      await writeModelSetting(ctx, ctx.workspace, "defaultModel", "chat", input.model);
    }),

  /** Model used for chat titles; must be routable. Owner only. */
  setTitleModel: ownedWorkspaceProcedure
    .input(modelChoiceInput)
    .mutation(async ({ ctx, input }) => {
      await writeModelSetting(ctx, ctx.workspace, "titleModel", "chat", input.model);
    }),

  /** Decisions model used to extract chat titles; must be routable and decisions-typed. Owner only. */
  setTitleDecisionsModel: ownedWorkspaceProcedure
    .input(modelChoiceInput)
    .mutation(async ({ ctx, input }) => {
      await writeModelSetting(ctx, ctx.workspace, "titleDecisionsModel", "decisions", input.model);
    }),

  /** Model that repairs Rich UI a reply got wrong; must be routable. Owner only. */
  setOpenUiRepairModel: ownedWorkspaceProcedure
    .input(modelChoiceInput)
    .mutation(async ({ ctx, input }) => {
      await writeModelSetting(ctx, ctx.workspace, "openUiRepairModel", "chat", input.model);
    }),
});
