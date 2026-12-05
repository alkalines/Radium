import { TRPCError } from "@trpc/server";
import {
  MAX_PREFERRED_MODELS,
  modelPreferencesSchema,
  modelSlugSchema,
} from "contracts/preferences/models";
import { eq } from "drizzle-orm";
import { z } from "zod";

import { userPreferences } from "../db/schema/preferences";
import { invalidate } from "../live/invalidations";
import type { Database } from "../ports/types";
import { router } from "../trpc/init";
import { sessionProcedure } from "../trpc/procedures";

type ModelList = "pinnedModels" | "hiddenModels";

/**
 * Adds `model` to one list (removing it from the other: pinned and hidden are exclusive) or
 * removes it from that list. Repeating a call is a no-op; a full list refuses new slugs. The row
 * is locked for the read-modify-write so concurrent toggles from two Tabs never drop each other.
 */
async function setModelPreference(
  db: Database,
  input: { userId: string; model: string; list: ModelList; enabled: boolean },
): Promise<void> {
  const other: ModelList = input.list === "pinnedModels" ? "hiddenModels" : "pinnedModels";

  await db.transaction(async (tx) => {
    if (input.enabled) {
      await tx.insert(userPreferences).values({ userId: input.userId }).onConflictDoNothing();
    }
    const [row] = await tx
      .select()
      .from(userPreferences)
      .where(eq(userPreferences.userId, input.userId))
      .for("update");
    if (!row) return;

    const current = row[input.list];
    const listed = current.includes(input.model);
    if (input.enabled && !listed && current.length >= MAX_PREFERRED_MODELS) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "Model preference limit reached.",
      });
    }

    const without = (slugs: string[]) => slugs.filter((slug) => slug !== input.model);
    await tx
      .update(userPreferences)
      .set(
        input.enabled
          ? {
              [input.list]: listed ? current : [...current, input.model],
              [other]: without(row[other]),
            }
          : { [input.list]: without(current) },
      )
      .where(eq(userPreferences.userId, input.userId));
  });
}

const preferencesKey = { path: ["preferences", "get"] };

/**
 * Per-user interface preferences. They follow the user across workspaces and never grant model
 * access: pickers still list only workspace-configured models.
 */
export const preferencesRouter = router({
  /** The caller's pinned and hidden model slugs; empty lists until the first change. */
  get: sessionProcedure.output(modelPreferencesSchema).query(async ({ ctx }) => {
    const [row] = await ctx.db
      .select({
        pinnedModels: userPreferences.pinnedModels,
        hiddenModels: userPreferences.hiddenModels,
      })
      .from(userPreferences)
      .where(eq(userPreferences.userId, ctx.identity.id));
    return row ?? { pinnedModels: [], hiddenModels: [] };
  }),

  /** Pins or unpins a model slug for the caller. Pinning also un-hides it. */
  setModelPinned: sessionProcedure
    .input(z.object({ model: modelSlugSchema, pinned: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      await setModelPreference(ctx.db, {
        userId: ctx.identity.id,
        model: input.model,
        list: "pinnedModels",
        enabled: input.pinned,
      });
      await invalidate(ctx.kv, [ctx.identity.id], [preferencesKey]);
    }),

  /** Hides or unhides a model slug for the caller. Hiding also un-pins it. */
  setModelHidden: sessionProcedure
    .input(z.object({ model: modelSlugSchema, hidden: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      await setModelPreference(ctx.db, {
        userId: ctx.identity.id,
        model: input.model,
        list: "hiddenModels",
        enabled: input.hidden,
      });
      await invalidate(ctx.kv, [ctx.identity.id], [preferencesKey]);
    }),
});
