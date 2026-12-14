import * as z from "zod";

const providerSort = z.enum(["price", "throughput", "latency"]);

/** USD price ceiling value: a per-unit amount as a number or a decimal string. */
const priceValue = z.union([
  z.number().finite().nonnegative(),
  z
    .string()
    .regex(/^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/)
    .refine((value) => Number.isFinite(Number(value))),
]);

/**
 * OpenRouter-compatible `provider` preferences supported by Radium routing. Token
 * `max_price` ceilings are USD per MILLION tokens; ceilings with no offer counterpart
 * fail closed during selection. Only finite, non-negative amounts are accepted.
 */
export const ProviderPreferences = z
  .object({
    order: z.optional(z.array(z.string())),
    allow_fallbacks: z.optional(z.boolean()),
    only: z.optional(z.array(z.string())),
    ignore: z.optional(z.array(z.string())),
    sort: z.optional(
      z.union([
        providerSort,
        z.object({ by: providerSort, partition: z.optional(z.enum(["model", "none"])) }),
      ]),
    ),
    require_parameters: z.optional(z.boolean()),
    max_price: z.optional(
      z
        .object({
          prompt: z.optional(priceValue),
          completion: z.optional(priceValue),
          request: z.optional(priceValue),
          image: z.optional(priceValue),
          audio: z.optional(priceValue),
          web_search: z.optional(priceValue),
          internal_reasoning: z.optional(priceValue),
          input_cache_read: z.optional(priceValue),
          input_cache_write: z.optional(priceValue),
        })
        .strict(),
    ),
  })
  .strict();

export type ProviderPreferencesValue = z.infer<typeof ProviderPreferences>;
