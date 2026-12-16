import * as z from "zod";
import { routingFields } from "../routing/extensions";

/*
 * OpenAI Responses (Open Responses-shaped) wire format accepted by
 * `POST /api/openai/v1/responses`. The request schema is the only runtime-parsed shape;
 * response and stream-event schemas exist for the encoder's inferred types, mirroring
 * `openai/types.ts`. Stateful chaining (`previous_response_id`, `store: true`,
 * `background: true`) is refused explicitly by the translator before routing.
 */

/** Ephemeral prompt-cache directive carried by content parts and tools. */
export const ResponsesCacheControl = z.object({
  type: z.literal("ephemeral"),
  ttl: z.optional(z.union([z.literal("5m"), z.literal("1h")])),
});
export type ResponsesCacheControl_Type = { type: "ephemeral"; ttl?: "5m" | "1h" };

const textPart = z.object({
  type: z.union([z.literal("input_text"), z.literal("output_text")]),
  text: z.string(),
  cache_control: z.optional(ResponsesCacheControl),
});

const messagePart = z.union([
  textPart,
  z.object({ type: z.literal("refusal"), refusal: z.string() }),
  z.object({
    type: z.literal("input_image"),
    image_url: z.optional(z.string()),
    file_id: z.optional(z.string()),
    detail: z.optional(z.string()),
    cache_control: z.optional(ResponsesCacheControl),
  }),
  z.object({
    type: z.literal("input_file"),
    file_data: z.optional(z.string()),
    file_id: z.optional(z.string()),
    file_url: z.optional(z.string()),
    filename: z.optional(z.string()),
    cache_control: z.optional(ResponsesCacheControl),
  }),
]);

/** Content of a Responses message item: text or typed parts. */
export const ResponsesMessageContent = z.union([z.string(), z.array(messagePart)]);

export type ResponsesMessageContent_Type = z.infer<typeof ResponsesMessageContent>;

const messageRole = z.union([
  z.literal("system"),
  z.literal("developer"),
  z.literal("user"),
  z.literal("assistant"),
]);

/** One `input` item of a Responses request. */
export const ResponsesInputItem = z.union([
  z.object({
    type: z.literal("message"),
    role: messageRole,
    content: ResponsesMessageContent,
  }),
  // Shorthand message item without a `type` discriminator.
  z.object({
    type: z.undefined().optional(),
    role: messageRole,
    content: ResponsesMessageContent,
  }),
  z.object({
    type: z.literal("reasoning"),
    id: z.optional(z.string()),
    encrypted_content: z.optional(z.string().nullish()),
    summary: z.optional(z.array(z.object({ type: z.string(), text: z.string() }))),
    content: z.optional(z.array(z.object({ type: z.string(), text: z.string() }))),
    signature: z.optional(z.string()),
    redacted_data: z.optional(z.string()),
  }),
  z.object({
    type: z.literal("function_call"),
    call_id: z.string(),
    name: z.string(),
    arguments: z.string(),
    id: z.optional(z.string()),
  }),
  z.object({
    type: z.literal("function_call_output"),
    call_id: z.string(),
    output: z.union([z.string(), z.array(messagePart)]),
  }),
  z.object({
    type: z.literal("custom_tool_call"),
    call_id: z.string(),
    name: z.string(),
    input: z.string(),
    id: z.optional(z.string()),
  }),
  z.object({
    type: z.literal("custom_tool_call_output"),
    call_id: z.string(),
    output: z.union([z.string(), z.array(messagePart)]),
  }),
  z.object({
    type: z.literal("compaction"),
    id: z.string(),
    encrypted_content: z.optional(z.string().nullish()),
  }),
  z.object({
    type: z.literal("compaction_trigger"),
  }),
  z.object({
    type: z.literal("item_reference"),
    id: z.string(),
  }),
]);

export type ResponsesInputItem_Type = z.infer<typeof ResponsesInputItem>;

const functionTool = z.object({
  type: z.literal("function"),
  name: z.string(),
  description: z.optional(z.string()),
  parameters: z.optional(z.record(z.string(), z.unknown())),
  strict: z.optional(z.boolean()),
  cache_control: z.optional(ResponsesCacheControl),
});

const customTool = z.object({
  type: z.literal("custom"),
  name: z.string(),
  description: z.optional(z.string()),
  format: z.optional(z.record(z.string(), z.unknown())),
  cache_control: z.optional(ResponsesCacheControl),
});

/** `POST /v1/responses` request body. */
export const Responses_RequestBody = z.strictObject({
  model: z.string(),
  input: z.union([z.string(), z.array(ResponsesInputItem)]),
  instructions: z.optional(z.string()),
  tools: z.optional(z.array(z.union([functionTool, customTool]))),
  tool_choice: z.optional(
    z.union([
      z.union([z.literal("auto"), z.literal("none"), z.literal("required")]),
      z.object({ type: z.literal("function"), name: z.string() }),
      z.object({ type: z.literal("custom"), name: z.string() }),
      z.object({
        type: z.literal("allowed_tools"),
        mode: z.union([z.literal("auto"), z.literal("required")]),
        tools: z.array(
          z.object({
            type: z.union([z.literal("function"), z.literal("custom")]),
            name: z.string(),
          }),
        ),
      }),
    ]),
  ),
  parallel_tool_calls: z.optional(z.boolean()),
  temperature: z.optional(z.number()),
  top_p: z.optional(z.number()),
  top_k: z.optional(z.int().positive()),
  max_output_tokens: z.optional(z.int().positive()),
  reasoning: z.optional(
    z.strictObject({
      effort: z.optional(z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"])),
      summary: z.optional(z.enum(["auto", "concise", "detailed"])),
      max_tokens: z.optional(z.int().positive()),
      enabled: z.optional(z.boolean()),
      exclude: z.optional(z.boolean()),
      context: z.optional(z.string()),
      mode: z.optional(z.string()),
    }),
  ),
  service_tier: z.optional(z.string()),
  prompt_cache_key: z.optional(z.string()),
  cache_control: z.optional(ResponsesCacheControl),
  user: z.optional(z.string()),
  safety_identifier: z.optional(z.string()),
  truncation: z.optional(z.union([z.literal("auto"), z.literal("disabled")])),
  prompt_cache_options: z.optional(
    z.strictObject({
      mode: z.optional(z.union([z.literal("implicit"), z.literal("explicit")])),
      ttl: z.optional(z.union([z.literal("30m"), z.literal("12h")])),
      prewarm: z.optional(z.boolean()),
    }),
  ),
  prompt_cache_retention: z.optional(z.union([z.literal("in_memory"), z.literal("24h")])),
  stream: z.optional(z.boolean()),
  store: z.optional(z.boolean()),
  previous_response_id: z.optional(z.string().nullish()),
  background: z.optional(z.boolean()),
  metadata: z.optional(z.record(z.string(), z.string())),
  include: z.optional(z.array(z.string())),
  context_management: z.optional(
    z.array(
      z.strictObject({
        type: z.literal("compaction"),
        compact_threshold: z.number(),
      }),
    ),
  ),
  compaction_trigger: z.optional(z.boolean()),
  text: z.optional(
    z.strictObject({
      format: z.optional(
        z.union([
          z.object({ type: z.literal("text") }),
          z.object({ type: z.literal("json_object") }),
          z.object({
            type: z.literal("json_schema"),
            name: z.string(),
            schema: z.optional(z.record(z.string(), z.unknown())),
            strict: z.optional(z.boolean()),
            description: z.optional(z.string()),
          }),
        ]),
      ),
      verbosity: z.optional(z.union([z.literal("low"), z.literal("medium"), z.literal("high")])),
    }),
  ),
  ...routingFields,
});

export type Responses_RequestBody_Type = z.infer<typeof Responses_RequestBody>;

/** One typed `output` item of a Responses response. */
export const ResponsesOutputItem = z.union([
  z.object({
    id: z.string(),
    type: z.literal("message"),
    status: z.string(),
    role: z.string(),
    content: z.array(
      z.union([
        z.object({
          type: z.literal("output_text"),
          text: z.string(),
          annotations: z.array(z.unknown()),
        }),
        z.object({ type: z.literal("refusal"), refusal: z.string() }),
      ]),
    ),
  }),
  z.object({
    id: z.string(),
    type: z.literal("reasoning"),
    status: z.string(),
    summary: z.array(z.object({ type: z.literal("summary_text"), text: z.string() })),
    encrypted_content: z.optional(z.string()),
    signature: z.optional(z.string()),
    redacted_data: z.optional(z.string()),
  }),
  z.object({
    id: z.string(),
    type: z.literal("function_call"),
    status: z.string(),
    call_id: z.string(),
    name: z.string(),
    arguments: z.string(),
  }),
  z.object({
    id: z.string(),
    type: z.literal("custom_tool_call"),
    status: z.string(),
    call_id: z.string(),
    name: z.string(),
    input: z.string(),
  }),
  z.object({
    id: z.string(),
    type: z.literal("compaction"),
    status: z.string(),
    encrypted_content: z.optional(z.string()),
  }),
]);

export type ResponsesOutputItem_Type = z.infer<typeof ResponsesOutputItem>;

/** Token usage of a Responses response. */
export const ResponsesUsage = z.object({
  input_tokens: z.number(),
  output_tokens: z.number(),
  total_tokens: z.number(),
  input_tokens_details: z.object({ cached_tokens: z.number().nullish() }),
  output_tokens_details: z.object({ reasoning_tokens: z.number().nullish() }),
});

export type ResponsesUsage_Type = z.infer<typeof ResponsesUsage>;

/** A Responses response object. */
export const Responses_Response = z.object({
  id: z.string(),
  object: z.literal("response"),
  created_at: z.number(),
  status: z.string(),
  error: z.object({ code: z.string().nullish(), message: z.string() }).nullable(),
  incomplete_details: z.object({ reason: z.string() }).nullable(),
  model: z.string(),
  output: z.array(ResponsesOutputItem),
  parallel_tool_calls: z.boolean(),
  tool_choice: z.union([z.string(), z.object({}).loose()]),
  tools: z.array(z.unknown()),
  temperature: z.number().nullish(),
  top_p: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  reasoning: z
    .object({
      effort: z.string().nullish(),
      summary: z.string().nullish(),
      max_tokens: z.number().optional(),
      enabled: z.boolean().optional(),
      exclude: z.boolean().optional(),
    })
    .optional(),
  text: z.object({ format: z.unknown().optional(), verbosity: z.string().nullish() }).optional(),
  service_tier: z.string().nullish().optional(),
  metadata: z.record(z.string(), z.string()).optional(),
  usage: ResponsesUsage.nullable(),
});

export type Responses_Response_Type = z.infer<typeof Responses_Response>;

const outputTextPart = z.object({
  type: z.literal("output_text"),
  text: z.string(),
  annotations: z.array(z.unknown()),
});

const sequenceNumber = z.number().optional();

/** One named SSE event of a streaming Responses response (`data.type` equals the event name). */
export const Responses_StreamEvent = z.union([
  z.object({
    type: z.union([z.literal("response.created"), z.literal("response.in_progress")]),
    sequence_number: sequenceNumber,
    response: Responses_Response,
  }),
  z.object({
    type: z.literal("response.output_item.added"),
    sequence_number: sequenceNumber,
    output_index: z.number(),
    item: ResponsesOutputItem,
  }),
  z.object({
    type: z.literal("response.output_item.done"),
    sequence_number: sequenceNumber,
    output_index: z.number(),
    item: ResponsesOutputItem,
  }),
  z.object({
    type: z.literal("response.content_part.added"),
    sequence_number: sequenceNumber,
    item_id: z.string(),
    output_index: z.number(),
    content_index: z.number(),
    part: outputTextPart,
  }),
  z.object({
    type: z.literal("response.content_part.done"),
    sequence_number: sequenceNumber,
    item_id: z.string(),
    output_index: z.number(),
    content_index: z.number(),
    part: outputTextPart,
  }),
  z.object({
    type: z.literal("response.output_text.delta"),
    sequence_number: sequenceNumber,
    item_id: z.string(),
    output_index: z.number(),
    content_index: z.number(),
    delta: z.string(),
  }),
  z.object({
    type: z.literal("response.output_text.done"),
    sequence_number: sequenceNumber,
    item_id: z.string(),
    output_index: z.number(),
    content_index: z.number(),
    text: z.string(),
  }),
  z.object({
    type: z.literal("response.reasoning_summary_part.added"),
    sequence_number: sequenceNumber,
    item_id: z.string(),
    output_index: z.number(),
    summary_index: z.number(),
    part: z.object({ type: z.literal("summary_text"), text: z.string() }),
  }),
  z.object({
    type: z.literal("response.reasoning_summary_part.done"),
    sequence_number: sequenceNumber,
    item_id: z.string(),
    output_index: z.number(),
    summary_index: z.number(),
    part: z.object({ type: z.literal("summary_text"), text: z.string() }),
  }),
  z.object({
    type: z.literal("response.reasoning_summary_text.delta"),
    sequence_number: sequenceNumber,
    item_id: z.string(),
    output_index: z.number(),
    summary_index: z.number(),
    delta: z.string(),
  }),
  z.object({
    type: z.literal("response.reasoning_summary_text.done"),
    sequence_number: sequenceNumber,
    item_id: z.string(),
    output_index: z.number(),
    summary_index: z.number(),
    text: z.string(),
  }),
  z.object({
    type: z.literal("response.function_call_arguments.delta"),
    sequence_number: sequenceNumber,
    item_id: z.string(),
    output_index: z.number(),
    delta: z.string(),
  }),
  z.object({
    type: z.literal("response.function_call_arguments.done"),
    sequence_number: sequenceNumber,
    item_id: z.string(),
    output_index: z.number(),
    name: z.string(),
    arguments: z.string(),
  }),
  z.object({
    type: z.literal("response.custom_tool_call_input.delta"),
    sequence_number: sequenceNumber,
    item_id: z.string(),
    output_index: z.number(),
    delta: z.string(),
  }),
  z.object({
    type: z.literal("response.custom_tool_call_input.done"),
    sequence_number: sequenceNumber,
    item_id: z.string(),
    output_index: z.number(),
    name: z.string(),
    input: z.string(),
  }),
  z.object({
    type: z.literal("response.completed"),
    sequence_number: sequenceNumber,
    response: Responses_Response,
  }),
  z.object({
    type: z.literal("response.incomplete"),
    sequence_number: sequenceNumber,
    response: Responses_Response,
  }),
  z.object({
    type: z.literal("response.failed"),
    sequence_number: sequenceNumber,
    response: Responses_Response,
  }),
  z.object({
    type: z.literal("error"),
    sequence_number: sequenceNumber,
    code: z.string().nullish(),
    message: z.string(),
    param: z.null(),
  }),
]);

export type Responses_StreamEvent_Type = z.infer<typeof Responses_StreamEvent>;
