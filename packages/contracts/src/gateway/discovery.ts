import { z } from "zod";
import { modelTypeSchema } from "./models";
import { providerPricingSchema, supportedParameterSchema } from "./provider";

/** Native facts only. A bare upstream id is a complete discovery record. */
export const discoveredModelSchema = z.object({
  upstreamId: z.string().trim().min(1).max(256),
  name: z.string().optional(),
  author: z.string().optional(),
  type: modelTypeSchema.optional(),
  context: z.number().optional(),
  maxOutput: z.number().optional(),
  pricing: providerPricingSchema.optional(),
  parameters: z.array(supportedParameterSchema).optional(),
  inputs: z.array(z.string()).optional(),
  outputs: z.array(z.string()).optional(),
  lifecycle: z.string().optional(),
  catalogueSlug: z.string().optional(),
});
export type DiscoveredModel = z.infer<typeof discoveredModelSchema>;
