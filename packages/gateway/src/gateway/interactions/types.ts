import * as z from "zod";

/*
 * Gemini Interactions wire format accepted by `POST /api/google/v1beta/interactions`. The
 * request schema is the only runtime-parsed shape; response, step and stream-event schemas
 * exist for the encoder's inferred types, mirroring the AI SDK's Google Interactions shapes.
 * The surface is stateless in v1: `previous_interaction_id` and `background: true` are refused
 * explicitly by the translator before routing.
 */

const textBlock = z.object({ type: z.literal("text"), text: z.string() });

const mediaBlock = z.object({
  type: z.union([
    z.literal("image"),
    z.literal("audio"),
    z.literal("video"),
    z.literal("document"),
  ]),
  data: z.optional(z.string()),
  mime_type: z.optional(z.string()),
  uri: z.optional(z.string()),
});

/** One content block of an Interactions request step. */
export const InteractionsContentBlock = z.union([textBlock, mediaBlock]);

export type InteractionsContentBlock_Type = z.infer<typeof InteractionsContentBlock>;

/** One input step (or bare content block) of an Interactions request. */
export const InteractionsInputItem = z.union([
  z.object({
    type: z.literal("user_input"),
    content: z.optional(z.array(InteractionsContentBlock)),
  }),
  z.object({
    type: z.literal("model_output"),
    content: z.optional(z.array(InteractionsContentBlock)),
  }),
  z.object({
    type: z.literal("thought"),
    signature: z.optional(z.string()),
    summary: z.optional(z.array(z.object({ type: z.string(), text: z.string() }))),
  }),
  z.object({
    type: z.literal("function_call"),
    id: z.string(),
    name: z.string(),
    arguments: z.optional(z.record(z.string(), z.unknown())),
  }),
  z.object({
    type: z.literal("function_result"),
    call_id: z.optional(z.string()),
    id: z.optional(z.string()),
    name: z.optional(z.string()),
    result: z.optional(z.unknown()),
    is_error: z.optional(z.boolean()),
  }),
  textBlock,
  mediaBlock,
]);

export type InteractionsInputItem_Type = z.infer<typeof InteractionsInputItem>;

/** `POST /v1beta/interactions` request body. */
export const Interactions_RequestBody = z.object({
  model: z.string(),
  input: z.union([z.string(), z.array(InteractionsInputItem)]),
  system_instruction: z.optional(
    z.union([
      z.string(),
      z.object({ content: z.array(InteractionsContentBlock) }),
      z.array(InteractionsContentBlock),
    ]),
  ),
  tools: z.optional(
    z.array(
      z.object({
        type: z.string(),
        name: z.optional(z.string()),
        description: z.optional(z.string()),
        parameters: z.optional(z.any()),
        strict: z.optional(z.boolean()),
        cache_control: z.optional(
          z.object({ type: z.literal("ephemeral"), ttl: z.optional(z.enum(["5m", "1h"])) }),
        ),
      }),
    ),
  ),
  generation_config: z.optional(
    z.object({
      temperature: z.optional(z.number()),
      top_p: z.optional(z.number()),
      top_k: z.optional(z.number()),
      max_output_tokens: z.optional(z.int().positive()),
      stop_sequences: z.optional(z.array(z.string())),
      seed: z.optional(z.int()),
      thinking_config: z.optional(
        z.object({
          thinking_budget: z.optional(z.number()),
          thinking_level: z.optional(z.string()),
          include_thoughts: z.optional(z.boolean()),
        }),
      ),
    }),
  ),
  stream: z.optional(z.boolean()),
  previous_interaction_id: z.optional(z.string().nullish()),
  background: z.optional(z.boolean()),
  store: z.optional(z.boolean()),
});

export type Interactions_RequestBody_Type = z.infer<typeof Interactions_RequestBody>;

/** One output step of an Interaction. */
export const InteractionsStep = z.union([
  z.object({
    type: z.literal("thought"),
    signature: z.optional(z.string()),
    summary: z.optional(z.array(z.object({ type: z.literal("text"), text: z.string() }))),
  }),
  z.object({
    type: z.literal("model_output"),
    content: z.array(textBlock),
  }),
  z.object({
    type: z.literal("function_call"),
    id: z.string(),
    name: z.string(),
    arguments: z.record(z.string(), z.unknown()),
  }),
]);

export type InteractionsStep_Type = z.infer<typeof InteractionsStep>;

/** Token usage of an Interaction. */
export const InteractionsUsage = z.object({
  total_tokens: z.number().nullish(),
  total_input_tokens: z.number().nullish(),
  total_output_tokens: z.number().nullish(),
  total_cached_tokens: z.optional(z.number()),
  total_thought_tokens: z.optional(z.number()),
});

export type InteractionsUsage_Type = z.infer<typeof InteractionsUsage>;

/** A completed Interaction response. */
export const Interactions_Response = z.object({
  id: z.string(),
  object: z.literal("interaction"),
  model: z.string(),
  status: z.string(),
  created: z.string(),
  updated: z.string(),
  steps: z.array(InteractionsStep),
  usage: InteractionsUsage.nullable(),
});

export type Interactions_Response_Type = z.infer<typeof Interactions_Response>;

const stepDelta = z.union([
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({
    type: z.literal("thought_summary"),
    content: z.object({ type: z.literal("text"), text: z.string() }),
  }),
  z.object({ type: z.literal("thought_signature"), signature: z.string() }),
  z.object({ type: z.literal("arguments_delta"), arguments: z.string() }),
]);

/** One named SSE event of a streaming Interactions response (`event:` line equals `event_type`). */
export const Interactions_StreamEvent = z.union([
  z.object({
    event_type: z.literal("interaction.created"),
    interaction: z.object({
      id: z.string(),
      status: z.string(),
      object: z.literal("interaction"),
      model: z.string(),
    }),
  }),
  z.object({
    event_type: z.literal("interaction.status_update"),
    interaction_id: z.string(),
    status: z.string(),
  }),
  z.object({
    event_type: z.literal("step.start"),
    index: z.number(),
    step: z.union([
      z.object({ type: z.literal("thought") }),
      z.object({ type: z.literal("model_output") }),
      z.object({
        type: z.literal("function_call"),
        id: z.string(),
        name: z.string(),
        arguments: z.object({}),
      }),
    ]),
  }),
  z.object({
    event_type: z.literal("step.delta"),
    index: z.number(),
    delta: stepDelta,
  }),
  z.object({ event_type: z.literal("step.stop"), index: z.number() }),
  z.object({
    event_type: z.literal("interaction.completed"),
    interaction: z.object({
      id: z.string(),
      status: z.string(),
      object: z.literal("interaction"),
      model: z.string(),
      usage: InteractionsUsage.nullable(),
    }),
  }),
  z.object({
    event_type: z.literal("error"),
    error: z.object({ message: z.string(), code: z.number(), status: z.string() }),
  }),
]);

export type Interactions_StreamEvent_Type = z.infer<typeof Interactions_StreamEvent>;

/** Google API canonical status name for an HTTP status (the `error.status` field). */
export function googleStatusName(status: number): string {
  switch (status) {
    case 400:
      return "INVALID_ARGUMENT";
    case 401:
      return "UNAUTHENTICATED";
    case 403:
      return "PERMISSION_DENIED";
    case 404:
      return "NOT_FOUND";
    case 409:
      return "ALREADY_EXISTS";
    case 429:
      return "RESOURCE_EXHAUSTED";
    case 499:
      return "CANCELLED";
    case 500:
      return "INTERNAL";
    case 502:
    case 503:
      return "UNAVAILABLE";
    case 504:
      return "DEADLINE_EXCEEDED";
    default:
      return "INTERNAL";
  }
}
