import { z } from "zod";
import { modelTypeSchema } from "./models";
import { providerPricingSchema, supportedParameterSchema } from "./provider";

/** Native facts only. A bare upstream id is a complete discovery record. */
export const discoveredModelSchema = z.object({
  upstreamId: z.string().trim().min(1).max(256),
  name: z.string().max(256).optional(),
  author: z.string().max(256).optional(),
  type: modelTypeSchema.optional(),
  context: z.number().int().nonnegative().optional(),
  maxOutput: z.number().int().nonnegative().optional(),
  pricing: providerPricingSchema.optional(),
  parameters: z.array(supportedParameterSchema).max(128).optional(),
  inputs: z.array(z.string().max(128)).max(128).optional(),
  outputs: z.array(z.string().max(128)).max(128).optional(),
  lifecycle: z.string().max(256).optional(),
  catalogueSlug: z.string().max(256).optional(),
});
export type DiscoveredModel = z.infer<typeof discoveredModelSchema>;
