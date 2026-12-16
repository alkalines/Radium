import { z } from "zod";

import { providerModelSchema } from "./provider";

/**
 * Global model identity (`models` and `authors` tables): shared by every workspace, written only
 * when an owner imports a model whose slug is new, never replaced afterwards. Pricing and
 * availability are per provider in the workspace snapshot, not here.
 */

export const modelTypeSchema = z.enum(["chat", "embedding", "decisions", "image-generation"]);

export const modelFeaturesSchema = z.object({
  reasoning_minimal: z.boolean().optional(),
  reasoning_none: z.boolean().optional(),
  reasoning_budget: z.boolean().optional(),
  reasoning_efforts: z.array(z.string()).optional(),
});

export type ModelFeatures = z.infer<typeof modelFeaturesSchema>;

export const modelArchitectureSchema = z.object({
  input_modalities: z.array(z.string()),
  output_modalities: z.array(z.string()),
  tokenizer: z.string(),
});

export type ModelArchitecture = z.infer<typeof modelArchitectureSchema>;

export const modelDefaultParametersSchema = z.object({
  temperature: z.number().optional(),
  top_p: z.number().optional(),
  frequency_penalty: z.number().optional(),
});

export type ModelDefaultParameters = z.infer<typeof modelDefaultParametersSchema>;

export const authorSchema = z.object({
  name: z.string().min(1).max(128),
  slug: z.string().min(1).max(128),
});

/** A global model record as the import UI supplies it; the author is resolved (or created) by slug. */
export const globalModelSchema = z.object({
  name: z.string().min(1).max(256),
  slug: z.string().min(1).max(256),
  /** Epoch ms. */
  launch_date: z.number(),
  type: modelTypeSchema,
  description: z.string().max(16_384),
  warning: z.string().max(4096).optional(),
  /** Link to published weights (Hugging Face). */
  model_weights: z.string().max(2048).optional(),
  reasoning: z.boolean(),
  features: modelFeaturesSchema,
  architecture: modelArchitectureSchema,
  default_parameters: modelDefaultParametersSchema.optional(),
  author: authorSchema,
});

export type GlobalModel = z.infer<typeof globalModelSchema>;

/**
 * One imported model: its global identity and the provider's offer of it. `provider.model` must
 * equal `global.slug`.
 */
export const importModelSchema = z
  .object({ global: globalModelSchema, provider: providerModelSchema })
  .refine((entry) => entry.provider.model === entry.global.slug, {
    message: "A provider model must reference its global model slug.",
  });

export type ImportModel = z.infer<typeof importModelSchema>;
