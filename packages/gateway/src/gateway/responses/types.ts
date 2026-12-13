import * as z from "zod";

/*
 * OpenAI Responses (Open Responses-shaped) wire format accepted by
 * `POST /api/openai/v1/responses`. The request schema is the only runtime-parsed shape;
 * response and stream-event schemas exist for the encoder's inferred types, mirroring
 * `openai/types.ts`. Stateful chaining (`previous_response_id`, `store: true`,
 * `background: true`) is refused explicitly by the translator before routing.
 */

const textPart = z.object({
  type: z.union([z.literal("input_text"), z.literal("output_text")]),
  text: z.string(),
});

const messagePart = z.union([
  textPart,
  z.object({ type: z.literal("refusal"), refusal: z.string() }),
  z.object({
    type: z.literal("input_image"),
    image_url: z.optional(z.string()),
    file_id: z.optional(z.string()),
    detail: z.optional(z.string()),
  }),
  z.object({
    type: z.literal("input_file"),
    file_data: z.optional(z.string()),
    file_id: z.optional(z.string()),
    filename: z.optional(z.string()),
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
    output: z.string(),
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
    output: z.string(),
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
  parameters: z.optional(z.any()),
  strict: z.optional(z.boolean()),
});

const customTool = z.object({
  type: z.literal("custom"),
  name: z.string(),
  description: z.optional(z.string()),
  format: z.optional(z.any()),
});

/** `POST /v1/responses` request body. */
export const Responses_RequestBody = z.object({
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
  max_output_tokens: z.optional(z.int().positive()),
  reasoning: z.optional(
    z.object({ effort: z.optional(z.string()), summary: z.optional(z.string()) }).loose(),
  ),
  service_tier: z.optional(z.string()),
  prompt_cache_key: z.optional(z.string()),
  stream: z.optional(z.boolean()),
  store: z.optional(z.boolean()),
  previous_response_id: z.optional(z.string().nullish()),
  background: z.optional(z.boolean()),
  metadata: z.optional(z.record(z.string(), z.string())),
  text: z.optional(
    z.object({
      format: z.optional(
        z.union([
          z.object({ type: z.literal("text") }),
          z.object({ type: z.literal("json_object") }),
          z.object({
            type: z.literal("json_schema"),
            name: z.string(),
            schema: z.optional(z.any()),
            strict: z.optional(z.boolean()),
            description: z.optional(z.string()),
          }),
        ]),
      ),
    }),
  ),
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
      z.object({
        type: z.literal("output_text"),
        text: z.string(),
        annotations: z.array(z.unknown()),
      }),
    ),
  }),
  z.object({
    id: z.string(),
    type: z.literal("reasoning"),
    status: z.string(),
    summary: z.array(z.object({ type: z.literal("summary_text"), text: z.string() })),
    encrypted_content: z.optional(z.string()),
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
  error: z.null(),
  incomplete_details: z.null(),
  model: z.string(),
  output: z.array(ResponsesOutputItem),
  parallel_tool_calls: z.boolean(),
  tool_choice: z.union([z.string(), z.object({}).loose()]),
  tools: z.array(z.unknown()),
  temperature: z.number().nullish(),
  top_p: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  usage: ResponsesUsage.nullable(),
});

export type Responses_Response_Type = z.infer<typeof Responses_Response>;

const outputTextPart = z.object({
  type: z.literal("output_text"),
  text: z.string(),
  annotations: z.array(z.unknown()),
});

/** One named SSE event of a streaming Responses response (`data.type` equals the event name). */
export const Responses_StreamEvent = z.union([
  z.object({
    type: z.union([z.literal("response.created"), z.literal("response.in_progress")]),
    response: Responses_Response,
  }),
  z.object({
    type: z.literal("response.output_item.added"),
    output_index: z.number(),
    item: ResponsesOutputItem,
  }),
  z.object({
    type: z.literal("response.output_item.done"),
    output_index: z.number(),
    item: ResponsesOutputItem,
  }),
  z.object({
    type: z.literal("response.content_part.added"),
    item_id: z.string(),
    output_index: z.number(),
    content_index: z.number(),
    part: outputTextPart,
  }),
  z.object({
    type: z.literal("response.content_part.done"),
    item_id: z.string(),
    output_index: z.number(),
    content_index: z.number(),
    part: outputTextPart,
  }),
  z.object({
    type: z.literal("response.output_text.delta"),
    item_id: z.string(),
    output_index: z.number(),
    content_index: z.number(),
    delta: z.string(),
  }),
  z.object({
    type: z.literal("response.output_text.done"),
    item_id: z.string(),
    output_index: z.number(),
    content_index: z.number(),
    text: z.string(),
  }),
  z.object({
    type: z.literal("response.reasoning_summary_part.added"),
    item_id: z.string(),
    output_index: z.number(),
    summary_index: z.number(),
    part: z.object({ type: z.literal("summary_text"), text: z.string() }),
  }),
  z.object({
    type: z.literal("response.reasoning_summary_part.done"),
    item_id: z.string(),
    output_index: z.number(),
    summary_index: z.number(),
    part: z.object({ type: z.literal("summary_text"), text: z.string() }),
  }),
  z.object({
    type: z.literal("response.reasoning_summary_text.delta"),
    item_id: z.string(),
    output_index: z.number(),
    summary_index: z.number(),
    delta: z.string(),
  }),
  z.object({
    type: z.literal("response.reasoning_summary_text.done"),
    item_id: z.string(),
    output_index: z.number(),
    summary_index: z.number(),
    text: z.string(),
  }),
  z.object({
    type: z.literal("response.function_call_arguments.delta"),
    item_id: z.string(),
    output_index: z.number(),
    delta: z.string(),
  }),
  z.object({
    type: z.literal("response.function_call_arguments.done"),
    item_id: z.string(),
    output_index: z.number(),
    name: z.string(),
    arguments: z.string(),
  }),
  z.object({
    type: z.literal("response.custom_tool_call_input.delta"),
    item_id: z.string(),
    output_index: z.number(),
    delta: z.string(),
  }),
  z.object({
    type: z.literal("response.custom_tool_call_input.done"),
    item_id: z.string(),
    output_index: z.number(),
    name: z.string(),
    input: z.string(),
  }),
  z.object({
    type: z.literal("response.completed"),
    response: Responses_Response,
  }),
  z.object({
    type: z.literal("error"),
    code: z.string().nullish(),
    message: z.string(),
    param: z.null(),
  }),
]);

export type Responses_StreamEvent_Type = z.infer<typeof Responses_StreamEvent>;
