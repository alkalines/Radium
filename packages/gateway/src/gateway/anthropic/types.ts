import * as z from "zod";

import { routingFields } from "../routing/extensions";

/*
 * Anthropic Messages wire format accepted by `POST /api/anthropic/v1/messages` (and listed by
 * `GET /api/anthropic/v1/models`). The request schema is the only runtime-parsed shape; unknown
 * fields are stripped here and kept only in the captured raw body. Response and stream-event
 * schemas exist for the encoder's inferred types, mirroring `openai/types.ts`.
 */

const cacheControl = z.object({
  type: z.literal("ephemeral"),
  ttl: z.optional(z.enum(["5m", "1h"])),
});

const imageSource = z.union([
  z.object({ type: z.literal("base64"), media_type: z.string(), data: z.string() }).loose(),
  z.object({ type: z.literal("url"), url: z.string() }).loose(),
  z.object({ type: z.literal("file"), file_id: z.string() }).loose(),
]);

const imageBlock = z.object({
  type: z.literal("image"),
  source: imageSource,
  cache_control: z.optional(cacheControl),
});

const documentSource = z.union([
  z.object({ type: z.literal("url"), url: z.string() }).loose(),
  z.object({ type: z.literal("base64"), media_type: z.string(), data: z.string() }).loose(),
  z.object({ type: z.literal("file"), file_id: z.string() }).loose(),
  z
    .object({ type: z.literal("text"), media_type: z.optional(z.string()), data: z.string() })
    .loose(),
]);

const documentBlock = z.object({
  type: z.literal("document"),
  source: documentSource,
  title: z.optional(z.string()),
  context: z.optional(z.string()),
  citations: z.optional(z.object({ enabled: z.boolean() }).loose()),
  cache_control: z.optional(cacheControl),
});

const textBlock = z.object({
  type: z.literal("text"),
  text: z.string(),
  cache_control: z.optional(cacheControl),
});

/**
 * One content block of a Messages request. Block types outside this union fail body
 * validation with a named path (an explicit 400), never a silent drop.
 */
export const MessagesRequestContentBlock = z.union([
  textBlock,
  imageBlock,
  documentBlock,
  z.object({
    type: z.literal("tool_use"),
    id: z.string(),
    name: z.string(),
    input: z.record(z.string(), z.unknown()),
  }),
  z.object({
    type: z.literal("tool_result"),
    tool_use_id: z.string(),
    content: z.optional(
      z.union([z.string(), z.array(z.union([textBlock, imageBlock, documentBlock]))]),
    ),
    is_error: z.optional(z.boolean()),
    cache_control: z.optional(cacheControl),
  }),
  z.object({
    type: z.literal("thinking"),
    thinking: z.string(),
    signature: z.optional(z.string()),
  }),
  z.object({
    type: z.literal("redacted_thinking"),
    data: z.string(),
  }),
]);

export type MessagesRequestContentBlock_Type = z.infer<typeof MessagesRequestContentBlock>;

const message = z.object({
  role: z.union([z.literal("user"), z.literal("assistant")]),
  content: z.union([z.string(), z.array(MessagesRequestContentBlock).min(1)]),
});

/** `POST /v1/messages` request body. `max_tokens` is required by Anthropic; the translator fills it. */
export const Messages_RequestBody = z.strictObject({
  model: z.string(),
  messages: z.array(message).min(1),
  system: z.optional(z.union([z.string(), z.array(textBlock)])),
  max_tokens: z.optional(z.int().positive()),
  temperature: z.optional(z.number()),
  top_p: z.optional(z.number()),
  top_k: z.optional(z.int().nonnegative()),
  stop_sequences: z.optional(z.array(z.string())),
  stream: z.optional(z.boolean()),
  tools: z.optional(
    z.array(
      z
        .object({
          type: z.optional(z.string()),
          name: z.optional(z.string()),
          description: z.optional(z.string()),
          input_schema: z.optional(z.record(z.string(), z.unknown())),
          strict: z.optional(z.boolean()),
          cache_control: z.optional(cacheControl),
        })
        .loose(),
    ),
  ),
  tool_choice: z.optional(
    z
      .object({
        type: z.union([z.literal("auto"), z.literal("none"), z.literal("any"), z.literal("tool")]),
        name: z.optional(z.string()),
        disable_parallel_tool_use: z.optional(z.boolean()),
      })
      .loose(),
  ),
  thinking: z.optional(
    z
      .object({
        type: z.union([z.literal("enabled"), z.literal("adaptive"), z.literal("disabled")]),
        budget_tokens: z.optional(z.int().nonnegative()),
      })
      .loose(),
  ),
  output_config: z.optional(
    z
      .object({
        format: z.optional(
          z
            .object({
              type: z.literal("json_schema"),
              schema: z.record(z.string(), z.unknown()),
              name: z.optional(z.string()),
              strict: z.optional(z.boolean()),
            })
            .loose(),
        ),
        effort: z.optional(z.enum(["low", "medium", "high", "xhigh", "max"])),
      })
      .loose(),
  ),
  reasoning: z.optional(
    z
      .object({
        exclude: z.optional(z.boolean()),
        max_tokens: z.optional(z.int().nonnegative()),
        effort: z.optional(z.string()),
      })
      .loose(),
  ),
  cache_control: z.optional(cacheControl),
  metadata: z.optional(z.object({ user_id: z.optional(z.string()) }).loose()),
  service_tier: z.optional(z.string()),
  ...routingFields,
});

export type Messages_RequestBody_Type = z.infer<typeof Messages_RequestBody>;

/** One block of a Messages response. */
export const Messages_ResponseContentBlock = z.union([
  z.object({
    type: z.literal("text"),
    text: z.string(),
    citations: z.optional(z.array(z.unknown())),
  }),
  z.object({
    type: z.literal("thinking"),
    thinking: z.string(),
    signature: z.string(),
  }),
  z.object({
    type: z.literal("redacted_thinking"),
    data: z.string(),
  }),
  z.object({
    type: z.literal("tool_use"),
    id: z.string(),
    name: z.string(),
    input: z.object({}).loose(),
  }),
]);

export type Messages_ResponseContentBlock_Type = z.infer<typeof Messages_ResponseContentBlock>;

/** Token usage of a Messages response or `message_delta` event. */
export const Messages_Usage = z.object({
  input_tokens: z.number(),
  output_tokens: z.number(),
  cache_creation_input_tokens: z.optional(z.number()),
  cache_read_input_tokens: z.optional(z.number()),
  cache_creation: z.optional(
    z.object({
      ephemeral_1h_input_tokens: z.number(),
      ephemeral_5m_input_tokens: z.number(),
    }),
  ),
});

export type Messages_Usage_Type = z.infer<typeof Messages_Usage>;

/** A non-streaming Messages response. */
export const Messages_Response = z.object({
  id: z.string(),
  type: z.literal("message"),
  role: z.literal("assistant"),
  model: z.string(),
  content: z.array(Messages_ResponseContentBlock),
  stop_reason: z.union([
    z.literal("end_turn"),
    z.literal("max_tokens"),
    z.literal("stop_sequence"),
    z.literal("tool_use"),
    z.literal("refusal"),
    z.literal("pause_turn"),
    z.literal("model_context_window_exceeded"),
  ]),
  stop_sequence: z.string().nullable(),
  usage: Messages_Usage,
});

export type Messages_Response_Type = z.infer<typeof Messages_Response>;

const contentBlockDelta = z.union([
  z.object({ type: z.literal("text_delta"), text: z.string() }),
  z.object({ type: z.literal("thinking_delta"), thinking: z.string() }),
  z.object({ type: z.literal("signature_delta"), signature: z.string() }),
  z.object({ type: z.literal("input_json_delta"), partial_json: z.string() }),
]);

const streamContentBlock = z.union([
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("thinking"), thinking: z.string(), signature: z.string() }),
  z.object({ type: z.literal("redacted_thinking"), data: z.string() }),
  z.object({
    type: z.literal("tool_use"),
    id: z.string(),
    name: z.string(),
    input: z.object({}).loose(),
  }),
]);

/** One named SSE event of a streaming Messages response (`event:` line equals `type`). */
export const Messages_StreamEvent = z.union([
  z.object({
    type: z.literal("message_start"),
    message: z.object({
      id: z.string(),
      type: z.literal("message"),
      role: z.literal("assistant"),
      model: z.string(),
      content: z.array(Messages_ResponseContentBlock),
      stop_reason: z.null(),
      stop_sequence: z.null(),
      usage: Messages_Usage,
    }),
  }),
  z.object({
    type: z.literal("content_block_start"),
    index: z.number(),
    content_block: streamContentBlock,
  }),
  z.object({
    type: z.literal("content_block_delta"),
    index: z.number(),
    delta: contentBlockDelta,
  }),
  z.object({ type: z.literal("content_block_stop"), index: z.number() }),
  z.object({
    type: z.literal("message_delta"),
    delta: z.object({
      stop_reason: Messages_Response["shape"]["stop_reason"],
      stop_sequence: z.string().nullable(),
    }),
    usage: Messages_Usage,
  }),
  z.object({ type: z.literal("message_stop") }),
  z.object({ type: z.literal("ping") }),
  z.object({
    type: z.literal("error"),
    error: z.object({ type: z.string(), message: z.string() }),
  }),
]);

export type Messages_StreamEvent_Type = z.infer<typeof Messages_StreamEvent>;

/** Error envelope of the Messages surface: `{ type: "error", error: { type, message } }`. */
export function anthropicErrorStatusType(status: number): string {
  if (status === 400) return "invalid_request_error";
  if (status === 401) return "authentication_error";
  if (status === 403) return "permission_error";
  if (status === 404) return "not_found_error";
  if (status === 413) return "request_too_large";
  if (status === 429) return "rate_limit_error";
  if (status === 529) return "overloaded_error";
  return "api_error";
}
