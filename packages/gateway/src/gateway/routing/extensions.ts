import * as z from "zod";

import { routingPreferencesFromRequest, type RoutingPreferences } from "./preferences";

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

/** Maximum ordered fallback models honored per request; bounds per-model routing work. */
export const MAX_FALLBACK_MODELS = 10;
/**
 * OpenRouter routing extension fields every protocol surface accepts. Spread this shape
 * into each request schema; read the normalized values with {@link routingOptions}.
 */
export const routingFields = {
  provider: z.optional(z.union([z.string(), ProviderPreferences])),
  session_id: z.optional(z.string().min(1).max(256)),
  models: z.optional(z.array(z.string().min(1).max(256)).min(1).max(MAX_FALLBACK_MODELS)),
  min_p: z.optional(z.number().min(0).max(1)),
  top_a: z.optional(z.number().min(0).max(1)),
  repetition_penalty: z.optional(z.number().min(0).max(2)),
};

/** The extension fields of a parsed request body, as {@link routingOptions} consumes them. */
export type RoutingExtensionFields = {
  provider?: string | ProviderPreferencesValue;
  session_id?: string;
  models?: string[];
  min_p?: number;
  top_a?: number;
  repetition_penalty?: number;
};

// Request schemas have validated the values. Only inspect controls that were actually
// supplied, never model defaults or the contents of messages and tools.
type WireFields = Record<string, unknown>;

// Wire field name -> offer `supported_parameters` name. Several wire spellings of one
// parameter (Chat `max_completion_tokens`, Responses/Interactions `max_output_tokens`)
// all map to the offer's `max_tokens`.
const directWireParameters = [
  ["temperature", "temperature"],
  ["top_p", "top_p"],
  ["top_k", "top_k"],
  ["frequency_penalty", "frequency_penalty"],
  ["presence_penalty", "presence_penalty"],
  ["repetition_penalty", "repetition_penalty"],
  ["min_p", "min_p"],
  ["top_a", "top_a"],
  ["seed", "seed"],
  ["logit_bias", "logit_bias"],
  ["logprobs", "logprobs"],
  ["top_logprobs", "top_logprobs"],
  ["max_tokens", "max_tokens"],
  ["max_completion_tokens", "max_tokens"],
  ["max_output_tokens", "max_tokens"],
  ["stop", "stop"],
  ["stop_sequences", "stop"],
  ["tools", "tools"],
  ["tool_choice", "tool_choice"],
  ["parallel_tool_calls", "parallel_tool_calls"],
  ["verbosity", "verbosity"],
  ["functions", "tools"],
  ["function_call", "tool_choice"],
  ["reasoning", "reasoning"],
  ["reasoning_effort", "reasoning"],
  ["thinking", "reasoning"],
  ["thinking_level", "reasoning"],
  ["thinking_summaries", "reasoning"],
  ["thinking_budget", "reasoning"],
] as const;

const structuredFormatProbe = z.union([
  z.object({ type: z.literal("json_schema") }),
  z.object({ type: z.literal("text"), schema: z.object({}) }),
]);

function collectFormat(format: unknown, into: Set<string>) {
  if (format == null) return;
  into.add("response_format");
  const entries = Array.isArray(format) ? format : [format];
  if (entries.some((entry) => structuredFormatProbe.safeParse(entry).success))
    into.add("structured_outputs");
}

/** Add the parameters one probed field set carries, including structured-output detection. */
function collectDirectParameters(fields: WireFields, into: Set<string>): void {
  for (const [field, parameter] of directWireParameters) {
    if (fields[field] != null) into.add(parameter);
  }
  collectFormat(fields.response_format, into);
}

/**
 * The offer `supported_parameters` names for the generation fields actually present in a
 * parsed wire request, across Chat Completions, Responses, Anthropic Messages and
 * Interactions spellings (including nested `generation_config` and Responses `text`).
 * Presence is non-null/non-undefined; gateway-filled defaults are not wire fields, so
 * they never appear here. Used only under `require_parameters`.
 */
export function requestedWireParameters(request: unknown): string[] {
  if (!request || typeof request !== "object" || Array.isArray(request)) return [];
  const fields = request as WireFields;
  const parameters = new Set<string>();
  collectDirectParameters(fields, parameters);
  const config = fields.generation_config;
  if (config && typeof config === "object") {
    collectDirectParameters(config as WireFields, parameters);
    if (
      "thinking_config" in config &&
      config.thinking_config &&
      typeof config.thinking_config === "object"
    ) {
      collectDirectParameters(config.thinking_config as WireFields, parameters);
    }
  }
  for (const control of [fields.text, fields.output_config]) {
    if (!control || typeof control !== "object") continue;
    if ("format" in control) collectFormat(control.format, parameters);
    if ("verbosity" in control && control.verbosity != null) parameters.add("verbosity");
    if ("effort" in control && control.effort != null) parameters.add("reasoning");
  }
  const choice = fields.tool_choice;
  if (
    choice &&
    typeof choice === "object" &&
    "disable_parallel_tool_use" in choice &&
    choice.disable_parallel_tool_use != null
  ) {
    parameters.add("parallel_tool_calls");
  }
  return [...parameters];
}

/**
 * Normalize one parsed request's routing extension fields for the shared pipeline:
 * `{ preferences, models }` spreads straight into `runCompletion`. `preferences` carries
 * the provider filters/order/sort/fallback flag plus the derived `require_parameters`
 * set and normalized `max_price` ceilings; `models` is the ordered fallback list, capped
 * at {@link MAX_FALLBACK_MODELS}. The wire request is only probed when
 * `require_parameters` is actually set.
 */
export function routingOptions(request: RoutingExtensionFields & Record<string, unknown>): {
  preferences: RoutingPreferences;
  models: string[] | undefined;
} {
  const provider = request.provider;
  const requireParameters =
    typeof provider === "object" && provider !== undefined && provider.require_parameters === true;
  return {
    preferences: routingPreferencesFromRequest(
      provider,
      requireParameters ? requestedWireParameters(request) : [],
    ),
    models:
      request.models && request.models.length > MAX_FALLBACK_MODELS
        ? request.models.slice(0, MAX_FALLBACK_MODELS)
        : request.models,
  };
}
