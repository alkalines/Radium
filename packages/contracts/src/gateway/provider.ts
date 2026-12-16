import { z } from "zod";

/**
 * Gateway provider contracts: the workspace-local provider snapshot (endpoint, adapter package and
 * the models it offers with their pricing) and the helpers every reader of it shares. Ported from
 * Convex `src/workspaces/provider.ts`; field names stay snake_case because snapshots are stored as
 * `jsonb` and imported verbatim.
 */

/**
 * Provider adapter packages the server can connect to (`server/src/gateway/connector.ts`).
 * `radium-local-ai` is server-internal (the custom provider in the gateway package): local
 * registration creates it, snapshots name it, and no external catalogue offers it.
 */
export const providerNpmSchema = z.enum([
  "@openrouter/ai-sdk-provider",
  "@ai-sdk/openai",
  "@ai-sdk/openai-compatible",
  "@ai-sdk/anthropic",
  "@ai-sdk/google",
  "@opencoredev/loginwithchatgpt-ai",
  "radium-local-ai",
]);

export type ProviderNpm = z.infer<typeof providerNpmSchema>;

/** Slug of the Login with ChatGPT subscription provider. */
export const OPENAI_CODEX_SLUG = "openai-codex";

/** Adapter id of the one Radium Local AI provider (see {@link RADIUM_LOCAL_AI_SLUG}). */
export const RADIUM_LOCAL_AI_NPM = "radium-local-ai" as const;

/** Slug of the workspace's single Radium Local AI provider, holding every local offer. */
export const RADIUM_LOCAL_AI_SLUG = "radium-local-ai";

const tokenRateFields = {
  input: z.string(),
  output: z.string(),
  cache_read: z.string().optional(),
  cache_write: z.string().optional(),
  cache_write_1h: z.string().optional(),
};

/** USD per-token rates (decimal strings) with optional whole-request context thresholds. */
export const providerPricingSchema = z.object({
  ...tokenRateFields,
  tiers: z.array(z.object({ context: z.number(), ...tokenRateFields })).optional(),
});

export type ProviderPricing = z.infer<typeof providerPricingSchema>;

/** Supported, explicit model-mode overrides; never arbitrary upstream request bodies. */
export const inferenceModeSchema = z.object({
  id: z.string(),
  source: z.string().optional(),
  pricing: providerPricingSchema.optional(),
  provider_body: z.object({
    service_tier: z.string().optional(),
    speed: z.enum(["fast", "standard"]).optional(),
    reasoning: z.object({ mode: z.enum(["standard", "pro"]) }).optional(),
  }),
  provider_headers: z.record(z.string(), z.string()).optional(),
});

export type InferenceMode = z.infer<typeof inferenceModeSchema>;

/** Explicitly advertised service tier and its optional per-token USD quote. */
export const serviceTierSchema = z.object({
  id: z.string(),
  source: z.string().optional(),
  pricing: providerPricingSchema.optional(),
});

export type ServiceTier = z.infer<typeof serviceTierSchema>;

export const supportedParameterSchema = z.enum([
  "temperature",
  "top_p",
  "top_k",
  "frequency_penalty",
  "presence_penalty",
  "repetition_penalty",
  "min_p",
  "top_a",
  "seed",
  "max_tokens",
  "logit_bias",
  "logprobs",
  "top_logprobs",
  "response_format",
  "structured_outputs",
  "stop",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "verbosity",
  "reasoning",
]);

/** One model a provider offers, keyed by the global model slug (`model`). */
export const providerModelSchema = z.object({
  availability: z.literal("unavailable").optional(),
  /** Global `models.slug`. */
  model: z.string().min(1).max(256),
  /** Model id sent upstream; absent means `model`. */
  upstream_model_id: z.string().optional(),
  /**
   * Base URL of the engine serving this offer. Only the `radium-local-ai` provider carries
   * one (each engine endpoint differs, so the snapshot-level `api` cannot name them all);
   * absent falls back to the provider's `api`.
   */
  endpoint: z.string().optional(),
  quantization: z.enum(["int4", "int8", "fp4", "fp6", "fp8", "fp16", "bf16", "fp32"]).optional(),
  context: z.number(),
  max_output: z.number(),
  pricing: providerPricingSchema,
  service_tiers: z.array(serviceTierSchema).optional(),
  inference_modes: z.array(inferenceModeSchema).optional(),
  supported_parameters: z.array(supportedParameterSchema),
  promotions: z
    .object({
      input: z.string().optional(),
      output: z.string().optional(),
      cache_read: z.string().optional(),
      cache_write: z.string().optional(),
    })
    .optional(),
  moderated: z.boolean(),
});

export type ProviderModel = z.infer<typeof providerModelSchema>;

/** Upper bound on models per provider snapshot; keeps the `jsonb` document and reads bounded. */
export const MAX_PROVIDER_MODELS = 500;

/** Provider metadata without its models, as the owner imports or edits it. */
export const providerInfoSchema = z.object({
  slug: z
    .string()
    .min(1)
    .max(128)
    .regex(
      /^[a-z0-9][a-z0-9._-]*$/,
      "Provider slugs use lowercase letters, digits, '.', '_' and '-'.",
    ),
  name: z.string().min(1).max(128),
  npm: providerNpmSchema,
  /** Credential value names (environment variables) every credential must set. */
  env: z.array(z.string().min(1).max(128)).max(16),
  /** models.dev provider id the snapshot came from, for logos and catalogue refreshes. */
  catalogue_provider: z.string().optional(),
  credential_type: z.enum(["api_key", "oauth"]).optional(),
  /** Login flow of an OAuth provider (`chatgpt-device`). */
  oauth_flow: z.string().optional(),
  doc: z.string().optional(),
  /** Base URL; required for `@ai-sdk/openai-compatible`. */
  api: z.string().optional(),
});

/** Immutable provider metadata captured for one workspace's local routing. */
export const providerSnapshotSchema = providerInfoSchema.extend({
  /** Workspace owner routing exclusions, including models this provider has not listed yet. */
  disabled_models: z.array(providerModelSchema.shape.model).optional(),
  models: z.array(providerModelSchema).max(MAX_PROVIDER_MODELS),
});

export type ProviderSnapshot = z.infer<typeof providerSnapshotSchema>;

/**
 * Every configured model has a `default` tier, including snapshots saved before tiers existed.
 * Missing default-tier rates inherit the model's base quote; explicit zero rates remain zero.
 */
export function serviceTiersForModel(model: {
  pricing: ProviderPricing;
  service_tiers?: ServiceTier[];
}): ServiceTier[] {
  const configured = model.service_tiers ?? [];
  const standard = configured.find((tier) => tier.id === "default");
  return [
    {
      ...standard,
      id: "default",
      source: standard?.source ?? "base",
      pricing: standard?.pricing ?? model.pricing,
    },
    ...configured.filter((tier) => tier.id !== "default"),
  ];
}

/** A snapshot with every model's tiers normalized by {@link serviceTiersForModel}. */
export function normalizeProviderSnapshot(provider: ProviderSnapshot): ProviderSnapshot {
  return {
    ...provider,
    models: provider.models.map((model) => ({
      ...model,
      service_tiers: serviceTiersForModel(model),
    })),
  };
}

/** One FNV-1a 32-bit pass over `value`, hex-padded (offer-key material; see below). */
function fnv1aHex(value: string, basis: number): string {
  let hash = basis;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * Stable identity of one Radium Local AI offer: a hash of its catalogue slug, upstream id and
 * endpoint. Two offers of the same catalogue model from different engines (different endpoints
 * and usually different upstream ids) key differently, while re-registering the same offer
 * keys identically and replaces only itself. Routing state and loaded markers key on this
 * (see `localAiCandidateId` and the local-loaded marker key) because the public provider slug
 * is shared by every local offer. Collisions only merge routing state for two offers, never
 * data, and 500 offers per snapshot keep the birthday bound negligible at 64 bits.
 */
export function localAiOfferKey(offer: {
  model: string;
  upstream_model_id?: string;
  endpoint?: string;
}): string {
  const material = `${offer.model}\n${offer.upstream_model_id ?? ""}\n${offer.endpoint ?? ""}`;
  return fnv1aHex(material, 0x811c9dc5) + fnv1aHex(material, 0x1000193);
}

/** Routing candidate id of one local offer: public provider slug plus its offer key. */
export function localAiCandidateId(providerSlug: string, offerKey: string): string {
  return `${providerSlug}~${offerKey}`;
}

/** Show a masked credential preview without exposing any but its final four characters. */
export function credentialPreview(credential: string) {
  if (credential.length <= 4) return "****";
  return `****${credential.slice(-4)}`;
}
