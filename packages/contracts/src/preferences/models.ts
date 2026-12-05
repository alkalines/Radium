import { z } from "zod";

/** Entries per list; a full list refuses new slugs until one is removed. */
export const MAX_PREFERRED_MODELS = 200;

export const MAX_MODEL_SLUG_LENGTH = 200;

export const modelSlugSchema = z.string().min(1).max(MAX_MODEL_SLUG_LENGTH);

/**
 * The signed-in user's pinned and hidden model slugs, across workspaces. Mutually exclusive,
 * deduplicated, in insertion order. They never grant model access: pickers still list only
 * models the workspace configured.
 */
export const modelPreferencesSchema = z.object({
  pinnedModels: z.array(z.string()),
  hiddenModels: z.array(z.string()),
});

export type ModelPreferences = z.infer<typeof modelPreferencesSchema>;
