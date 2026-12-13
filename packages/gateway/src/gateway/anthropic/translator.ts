import {
  jsonSchema,
  tool,
  type LanguageModelUsage,
  type ModelMessage,
  type TextStreamPart,
  type ToolSet,
} from "ai";

import type { RoutedProvider } from "../connector";
import {
  CompletionRequestError,
  CompletionStreamError,
  GenerationSettlement,
  cacheFactsFromTtls,
  createAISDKStream,
  runCompletion,
  throwStreamError,
  type CanonicalRequest,
  type PipelineCompletionContext,
  type ProtocolSpec,
  type TranslatorStream,
  type genCallbackType,
} from "../pipeline";
import type { SettledGeneration } from "../pipeline";
import { GatewayRequestError } from "../routable";
import { RoutingError } from "../routing/execute";
import { boundedMessage, type UpstreamFailure } from "../routing/failures";
import { extractRoutingSessionFromTexts, explicitClientSessionId } from "../routing/session";
import {
  anthropicErrorStatusType,
  type Messages_Response_Type,
  type Messages_StreamEvent_Type,
  type Messages_Usage_Type,
  type Messages_RequestBody_Type,
  type MessagesRequestContentBlock_Type,
} from "./types";

export type { SettledGeneration };

/** Error envelope of the Messages surface for one status and message. */
export function anthropicErrorBody(message: string, status: number) {
  return {
    type: "error" as const,
    error: { type: anthropicErrorStatusType(status), message: boundedMessage(message) },
  };
}

/** Map a handled configuration/routing error to the Anthropic error envelope. */
export function anthropicErrorResponse(error: unknown): Response | undefined {
  if (error instanceof GatewayRequestError) {
    return Response.json(anthropicErrorBody(error.message, error.status), {
      status: error.status,
    });
  }
  if (error instanceof RoutingError) {
    const headers = new Headers();
    if (error.retryAfterMs !== undefined) {
      headers.set("Retry-After", String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))));
    }
    return Response.json(anthropicErrorBody(error.message, error.status), {
      status: error.status,
      headers,
    });
  }
  return undefined;
}

/** Framed Anthropic `error` event for a failure after output started (never retried). */
export function anthropicStreamErrorFrame(failure: UpstreamFailure, _providerSlug: string): string {
  const status = failure.status ?? (failure.kind === "empty_stream" ? 502 : 503);
  return `event: error\ndata: ${JSON.stringify(anthropicErrorBody(failure.message, status))}\n\n`;
}

/** Whether a stream part carries model content (vs. lifecycle parts like `start`). */
function isContentPart(part: TextStreamPart<ToolSet>): boolean {
  return (
    part.type === "text-start" ||
    part.type === "text-delta" ||
    part.type === "reasoning-start" ||
    part.type === "reasoning-delta" ||
    part.type === "tool-input-start" ||
    part.type === "tool-input-delta" ||
    part.type === "tool-call"
  );
}

/** Message id for a pipeline generation id (`gen-<uuid>` → `msg_<uuid>`). */
function messageIdFor(generationId: string): string {
  return `msg_${generationId.replace(/^gen-/, "")}`;
}

function blockText(blocks: MessagesRequestContentBlock_Type[] | undefined): string | undefined {
  if (!blocks) return undefined;
  const text = blocks
    .filter((block) => block.type === "text")
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("");
  return text || undefined;
}

/** First system/user/assistant texts of a Messages request, for the session hash fallback. */
export function anthropicSessionTexts(request: Messages_RequestBody_Type) {
  let user: string | undefined;
  let assistant: string | undefined;
  for (const message of request.messages) {
    const text = typeof message.content === "string" ? message.content : blockText(message.content);
    if (!text) continue;
    if (message.role === "user" && user === undefined) user = text;
    else if (message.role === "assistant" && assistant === undefined) assistant = text;
  }
  return {
    system: typeof request.system === "string" ? request.system : blockText(request.system),
    user,
    assistant,
  };
}

type UserPart = Extract<Extract<ModelMessage, { role: "user" }>["content"], unknown[]>[number];
type AssistantPart = Extract<
  Extract<ModelMessage, { role: "assistant" }>["content"],
  unknown[]
>[number];

function cacheProviderOptions(cacheControl: { ttl?: string } | undefined) {
  return cacheControl
    ? {
        providerOptions: {
          anthropic: { cacheControl },
          openrouter: { cacheControl },
        },
      }
    : {};
}

function userImagePart(
  block: Extract<MessagesRequestContentBlock_Type, { type: "image" }>,
): UserPart {
  if (block.source.type === "base64") {
    return {
      type: "image",
      image: block.source.data,
      mediaType: block.source.media_type,
    } as UserPart;
  }
  return { type: "image", image: new URL(block.source.url) } as UserPart;
}

type AnthropicToolOutput =
  | { type: "text"; value: string }
  | { type: "error-text"; value: string }
  | {
      type: "content";
      value: Array<
        { type: "text"; text: string } | { type: "image"; image: string | URL; mediaType?: string }
      >;
    };

function toolResultMessage(
  block: Extract<MessagesRequestContentBlock_Type, { type: "tool_result" }>,
  toolNamesByCallId: Map<string, string>,
): ModelMessage {
  const content = block.content;
  let output: AnthropicToolOutput;
  if (typeof content === "string" || content === undefined) {
    output = { type: "text", value: content ?? "" };
  } else if (content.every((part) => part.type === "text")) {
    output = { type: "text", value: content.map((part) => part.text).join("") };
  } else {
    const parts: Array<
      { type: "text"; text: string } | { type: "image"; image: string | URL; mediaType?: string }
    > = [];
    for (const part of content) {
      if (part.type === "text") parts.push({ type: "text", text: part.text });
      else if (part.source.type === "base64")
        parts.push({ type: "image", image: part.source.data, mediaType: part.source.media_type });
      else parts.push({ type: "image", image: new URL(part.source.url) });
    }
    output = { type: "content", value: parts };
  }
  if (block.is_error) {
    let text = "";
    if (output.type === "text") text = output.value;
    else if (output.type === "content") {
      text = output.value.map((part) => (part.type === "text" ? part.text : "")).join("");
    }
    output = { type: "error-text", value: text };
  }
  return {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: block.tool_use_id,
        toolName: toolNamesByCallId.get(block.tool_use_id) ?? block.tool_use_id,
        output,
      },
    ],
  } as ModelMessage;
}

/** Convert a Messages request body into canonical model messages. */
export function anthropicToModelMessages(request: Messages_RequestBody_Type): ModelMessage[] {
  const toolNamesByCallId = new Map<string, string>();
  const messages: ModelMessage[] = [];

  if (typeof request.system === "string") {
    if (request.system) messages.push({ role: "system", content: request.system });
  } else if (request.system) {
    for (const block of request.system) {
      if (block.type !== "text") continue;
      messages.push({
        role: "system",
        content: block.text,
        ...cacheProviderOptions(block.cache_control),
      });
    }
  }

  for (const message of request.messages) {
    if (typeof message.content === "string") {
      messages.push({ role: message.role, content: message.content } as ModelMessage);
      continue;
    }
    if (message.role === "user") {
      const pending: UserPart[] = [];
      const flush = () => {
        if (pending.length > 0) {
          messages.push({ role: "user", content: [...pending] });
          pending.length = 0;
        }
      };
      for (const block of message.content) {
        if (block.type === "text") {
          pending.push({
            type: "text",
            text: block.text,
            ...cacheProviderOptions(block.cache_control),
          } as UserPart);
        } else if (block.type === "image") {
          pending.push(userImagePart(block));
        } else if (block.type === "tool_result") {
          flush();
          messages.push(toolResultMessage(block, toolNamesByCallId));
        } else {
          throw new CompletionRequestError(`Unsupported user content block type ${block.type}.`);
        }
      }
      flush();
      continue;
    }
    const parts: AssistantPart[] = [];
    for (const block of message.content) {
      if (block.type === "text") {
        parts.push({ type: "text", text: block.text });
      } else if (block.type === "thinking") {
        parts.push({
          type: "reasoning",
          text: block.thinking,
          ...(block.signature
            ? { providerOptions: { anthropic: { signature: block.signature } } }
            : {}),
        } as AssistantPart);
      } else if (block.type === "redacted_thinking") {
        parts.push({
          type: "reasoning",
          text: "",
          providerOptions: { anthropic: { redactedData: block.data } },
        } as AssistantPart);
      } else if (block.type === "tool_use") {
        toolNamesByCallId.set(block.id, block.name);
        parts.push({
          type: "tool-call",
          toolCallId: block.id,
          toolName: block.name,
          input: block.input,
        } as AssistantPart);
      } else {
        throw new CompletionRequestError(`Unsupported assistant content block type ${block.type}.`);
      }
    }
    messages.push({
      role: "assistant",
      content: parts.length > 0 ? parts : "",
    } as ModelMessage);
  }

  return messages;
}

/** Cache-control TTLs declared by a Messages request (system, blocks and tools). */
export function anthropicCacheTtls(request: Messages_RequestBody_Type): Set<string> {
  const ttls = new Set<string>();
  const add = (cacheControl: { ttl?: "5m" | "1h" } | undefined) => {
    if (cacheControl) ttls.add(cacheControl.ttl ?? "5m");
  };
  if (Array.isArray(request.system)) for (const block of request.system) add(block.cache_control);
  for (const message of request.messages) {
    if (typeof message.content === "string") continue;
    for (const block of message.content) {
      if (block.type === "text" || block.type === "image") add(block.cache_control);
      if (block.type === "tool_result" && Array.isArray(block.content)) {
        for (const part of block.content) add(part.cache_control);
      }
    }
  }
  for (const toolDef of request.tools ?? []) add(toolDef.cache_control);
  return ttls;
}

function anthropicReasoning(thinking: Messages_RequestBody_Type["thinking"]) {
  if (!thinking) return undefined;
  if (thinking.type === "enabled") return { enabled: true, max_tokens: thinking.budget_tokens };
  if (thinking.type === "adaptive") return { enabled: true };
  return { enabled: false };
}

function anthropicToolChoice(
  choice: Messages_RequestBody_Type["tool_choice"],
): CanonicalRequest["toolChoice"] {
  if (!choice) return undefined;
  if (choice.type === "auto") return "auto";
  if (choice.type === "none") return "none";
  if (choice.type === "any") return "required";
  if (!choice.name) throw new CompletionRequestError("tool_choice tool requires a name.");
  return { type: "tool", toolName: choice.name };
}

/** Convert a Messages request for one routed attempt into the canonical pipeline request. */
export function anthropicToCanonical(
  request: Messages_RequestBody_Type,
  provider: RoutedProvider,
): CanonicalRequest {
  const offerMax = provider.info.model.max_output;
  const thinking = request.thinking;
  return {
    messages: anthropicToModelMessages(request),
    buildTools: () => {
      const tools: ToolSet = {};
      for (const definition of request.tools ?? []) {
        if (!definition.name || !definition.input_schema) {
          throw new CompletionRequestError(
            "Only function tools are supported on the Messages surface.",
            true,
          );
        }
        tools[definition.name] = tool({
          description: definition.description,
          inputSchema: jsonSchema(definition.input_schema),
          ...(definition.cache_control
            ? {
                providerOptions: {
                  anthropic: { cacheControl: definition.cache_control },
                  openrouter: { cacheControl: definition.cache_control },
                },
              }
            : {}),
        });
      }
      return tools;
    },
    toolChoice: anthropicToolChoice(request.tool_choice),
    maxOutputTokens: request.max_tokens ?? (offerMax > 0 ? offerMax : undefined),
    stopSequences: request.stop_sequences,
    temperature: request.temperature,
    topP: request.top_p,
    topK: request.top_k,
    reasoning: anthropicReasoning(thinking),
    serviceTier: request.service_tier,
    user: request.metadata?.user_id,
    parallelToolCalls: request.tool_choice?.disable_parallel_tool_use === true ? false : undefined,
    explicitCaching: anthropicCacheTtls(request).size > 0,
    present: {
      stop: request.stop_sequences != null,
      topK: request.top_k != null,
      seed: false,
      presencePenalty: false,
      frequencyPenalty: false,
    },
  };
}

type BlockState =
  | { kind: "text"; text: string }
  | { kind: "thinking"; text: string; signature?: string }
  | { kind: "redacted"; data: string }
  | { kind: "tool"; id: string; name: string; inputText: string; input?: unknown };

function providerField(
  part: TextStreamPart<ToolSet>,
  provider: string,
  field: string,
): string | undefined {
  const metadata = "providerMetadata" in part ? part.providerMetadata : undefined;
  const value = metadata?.[provider]?.[field];
  return typeof value === "string" ? value : undefined;
}

/** Accumulates SDK stream parts into Messages blocks, emitting SSE events when streaming. */
class AnthropicAssembler {
  readonly blocks: BlockState[] = [];
  private readonly open = new Map<string, number>();
  finishReason: string | undefined;

  constructor(private readonly emit?: (event: Messages_StreamEvent_Type) => void) {}

  private blockAt(index: number): BlockState | undefined {
    return this.blocks[index];
  }

  private openBlock(key: string, block: BlockState, start: Messages_StreamEvent_Type) {
    const index = this.blocks.length;
    this.blocks.push(block);
    this.open.set(key, index);
    this.emit?.(start);
    return index;
  }

  private stopBlock(index: number) {
    this.emit?.({ type: "content_block_stop", index });
  }

  /** Close every block still open (streaming only emits their stop events). */
  closeOpen() {
    for (const index of [...this.open.values()].sort((a, b) => a - b)) this.stopBlock(index);
    this.open.clear();
  }

  handle(part: TextStreamPart<ToolSet>, settlement: GenerationSettlement) {
    switch (part.type) {
      case "text-start":
      case "text-delta":
      case "text-end":
        this.handleTextParts(part, settlement);
        break;
      case "reasoning-start":
      case "reasoning-delta":
      case "reasoning-end":
        this.handleReasoningParts(part, settlement);
        break;
      case "tool-input-start":
      case "tool-input-delta":
      case "tool-call":
        this.handleToolParts(part, settlement);
        break;
      case "finish": {
        const reason: unknown = part.finishReason;
        if (typeof reason === "string") {
          this.finishReason = reason;
        } else {
          const record =
            typeof reason === "object" && reason !== null
              ? (reason as Record<string, unknown>)
              : undefined;
          const unified = record?.unified;
          this.finishReason = typeof unified === "string" ? unified : undefined;
        }
        break;
      }
      case "error": {
        settlement.markError(part.error);
        throw new CompletionStreamError(part.error, settlement.hasOutput);
      }
      default:
        break;
    }
  }

  private handleTextParts(
    part: Extract<TextStreamPart<ToolSet>, { type: "text-start" | "text-delta" | "text-end" }>,
    settlement: GenerationSettlement,
  ) {
    switch (part.type) {
      case "text-start": {
        this.openBlock(
          part.id,
          { kind: "text", text: "" },
          {
            type: "content_block_start",
            index: this.blocks.length,
            content_block: { type: "text", text: "" },
          },
        );
        break;
      }
      case "text-delta": {
        const index = this.open.get(part.id);
        const block = index === undefined ? undefined : this.blockAt(index);
        if (block?.kind !== "text") break;
        if (part.text) settlement.markOutput();
        block.text += part.text;
        if (part.text) {
          this.emit?.({
            type: "content_block_delta",
            index: index!,
            delta: { type: "text_delta", text: part.text },
          });
        }
        break;
      }
      case "text-end": {
        const index = this.open.get(part.id);
        if (index !== undefined) {
          this.stopBlock(index);
          this.open.delete(part.id);
        }
        break;
      }
    }
  }

  private handleReasoningParts(
    part: Extract<
      TextStreamPart<ToolSet>,
      { type: "reasoning-start" | "reasoning-delta" | "reasoning-end" }
    >,
    settlement: GenerationSettlement,
  ) {
    switch (part.type) {
      case "reasoning-start": {
        const redacted = providerField(part, "anthropic", "redactedData");
        if (redacted) {
          this.openBlock(
            part.id,
            { kind: "redacted", data: redacted },
            {
              type: "content_block_start",
              index: this.blocks.length,
              content_block: { type: "redacted_thinking", data: redacted },
            },
          );
        } else {
          this.openBlock(
            part.id,
            {
              kind: "thinking",
              text: "",
              signature: providerField(part, "anthropic", "signature"),
            },
            {
              type: "content_block_start",
              index: this.blocks.length,
              content_block: { type: "thinking", thinking: "", signature: "" },
            },
          );
        }
        break;
      }
      case "reasoning-delta": {
        const index = this.open.get(part.id);
        const block = index === undefined ? undefined : this.blockAt(index);
        if (block?.kind !== "thinking") break;
        if (!part.text || part.text === "[REDACTED]") break;
        settlement.markOutput();
        block.text += part.text;
        this.emit?.({
          type: "content_block_delta",
          index: index!,
          delta: { type: "thinking_delta", thinking: part.text },
        });
        break;
      }
      case "reasoning-end": {
        const index = this.open.get(part.id);
        const block = index === undefined ? undefined : this.blockAt(index);
        if (index === undefined) break;
        const signature = providerField(part, "anthropic", "signature");
        if (signature && block?.kind === "thinking") {
          block.signature = signature;
          this.emit?.({
            type: "content_block_delta",
            index,
            delta: { type: "signature_delta", signature },
          });
        }
        const redacted = providerField(part, "anthropic", "redactedData");
        if (redacted && block?.kind === "thinking" && !block.text) {
          this.blocks[index] = { kind: "redacted", data: redacted };
        }
        this.stopBlock(index);
        this.open.delete(part.id);
        break;
      }
    }
  }

  private handleToolParts(
    part: Extract<
      TextStreamPart<ToolSet>,
      { type: "tool-input-start" | "tool-input-delta" | "tool-call" }
    >,
    settlement: GenerationSettlement,
  ) {
    switch (part.type) {
      case "tool-input-start": {
        this.openBlock(
          part.id,
          { kind: "tool", id: part.id, name: part.toolName, inputText: "" },
          {
            type: "content_block_start",
            index: this.blocks.length,
            content_block: { type: "tool_use", id: part.id, name: part.toolName, input: {} },
          },
        );
        break;
      }
      case "tool-input-delta": {
        const index = this.open.get(part.id);
        const block = index === undefined ? undefined : this.blockAt(index);
        if (block?.kind !== "tool") break;
        if (part.delta) settlement.markOutput();
        block.inputText += part.delta;
        if (part.delta) {
          this.emit?.({
            type: "content_block_delta",
            index: index!,
            delta: { type: "input_json_delta", partial_json: part.delta },
          });
        }
        break;
      }
      case "tool-call": {
        settlement.markOutput();
        const index = this.open.get(part.toolCallId);
        const inputText =
          typeof part.input === "string" ? part.input : JSON.stringify(part.input ?? {});
        if (index !== undefined) {
          const block = this.blockAt(index);
          if (block?.kind === "tool") {
            block.input = part.input;
            if (!block.inputText) {
              block.inputText = inputText;
              this.emit?.({
                type: "content_block_delta",
                index,
                delta: { type: "input_json_delta", partial_json: inputText },
              });
            }
          }
          this.stopBlock(index);
          this.open.delete(part.toolCallId);
        } else {
          const block: BlockState = {
            kind: "tool",
            id: part.toolCallId,
            name: part.toolName,
            inputText,
            input: part.input,
          };
          const at = this.blocks.length;
          this.blocks.push(block);
          this.emit?.({
            type: "content_block_start",
            index: at,
            content_block: {
              type: "tool_use",
              id: part.toolCallId,
              name: part.toolName,
              input: {},
            },
          });
          this.emit?.({
            type: "content_block_delta",
            index: at,
            delta: { type: "input_json_delta", partial_json: inputText },
          });
          this.emit?.({ type: "content_block_stop", index: at });
        }
        break;
      }
    }
  }

  /** Assembled content blocks for the non-streaming Message. */
  content(): Messages_Response_Type["content"] {
    return this.blocks.map((block) => {
      if (block.kind === "text") return { type: "text" as const, text: block.text };
      if (block.kind === "thinking") {
        return {
          type: "thinking" as const,
          thinking: block.text,
          signature: block.signature ?? "",
        };
      }
      if (block.kind === "redacted")
        return { type: "redacted_thinking" as const, data: block.data };
      return {
        type: "tool_use" as const,
        id: block.id,
        name: block.name,
        input: toolInputObject(block),
      };
    });
  }

  stopReason(): Messages_Response_Type["stop_reason"] {
    if (this.finishReason === "length") return "max_tokens";
    if (this.finishReason === "content-filter") return "refusal";
    if (this.finishReason === "tool-calls" || this.blocks.some((b) => b.kind === "tool")) {
      return "tool_use";
    }
    return "end_turn";
  }
}

function toolInputObject(block: Extract<BlockState, { kind: "tool" }>): Record<string, unknown> {
  if (block.input && typeof block.input === "object" && !Array.isArray(block.input)) {
    return block.input as Record<string, unknown>;
  }
  try {
    const parsed: unknown = JSON.parse(block.inputText || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function anthropicUsage(
  usage: LanguageModelUsage,
  request: Messages_RequestBody_Type,
  rawFacts: { cacheWrite1h?: number },
): Messages_Usage_Type {
  const facts = cacheFactsFromTtls(anthropicCacheTtls(request), usage, rawFacts);
  const cacheWrite = usage.inputTokenDetails.cacheWriteTokens ?? 0;
  return {
    input_tokens: usage.inputTokens ?? 0,
    output_tokens: usage.outputTokens ?? 0,
    cache_creation_input_tokens: cacheWrite,
    cache_read_input_tokens: usage.inputTokenDetails.cacheReadTokens ?? 0,
    ...(facts.oneHour !== undefined
      ? {
          cache_creation: {
            ephemeral_1h_input_tokens: facts.oneHour,
            ephemeral_5m_input_tokens: Math.max(0, cacheWrite - facts.oneHour),
          },
        }
      : {}),
  };
}

function assembleMessage(
  assembler: AnthropicAssembler,
  usage: Messages_Usage_Type,
  request: Messages_RequestBody_Type,
  generationId: string,
): Messages_Response_Type {
  return {
    id: messageIdFor(generationId),
    type: "message",
    role: "assistant",
    model: request.model,
    content: assembler.content(),
    stop_reason: assembler.stopReason(),
    stop_sequence: null,
    usage,
  };
}

/** Adapt a Messages request to a non-streaming Message using the AI SDK. */
export async function AnthropicNonStreamingCompletion(
  request: Messages_RequestBody_Type,
  provider: RoutedProvider,
  settle: genCallbackType,
  generationId: string,
  requestSignal?: AbortSignal | null,
): Promise<Messages_Response_Type> {
  const abort = new AbortController();
  const startedAt = Date.now();
  let providerDispatched = false;
  const rawFacts: { cacheWrite1h?: number; serviceTier?: string } = {};
  const result = createAISDKStream(
    anthropicToCanonical(request, provider),
    provider,
    requestSignal ? AbortSignal.any([abort.signal, requestSignal]) : abort.signal,
    {
      onProviderCall: () => {
        providerDispatched = true;
      },
      rawFacts,
    },
  );
  const settlement = new GenerationSettlement({
    result,
    rawFacts,
    cacheTtls: anthropicCacheTtls(request),
    providerDispatched: () => providerDispatched,
    genId: () => messageIdFor(generationId),
    onSettled: settle,
    startedAt,
  });
  const assembler = new AnthropicAssembler();
  try {
    for await (const part of result.stream) assembler.handle(part, settlement);
  } catch (error) {
    settlement.markError(error);
    await settlement.settle();
    throwStreamError(error, settlement.hasOutput);
  }
  const message = assembleMessage(
    assembler,
    anthropicUsage(await result.usage, request, rawFacts),
    request,
    generationId,
  );
  await settlement.settle();
  return message;
}

/** Adapt a Messages request to a streaming Messages response (named SSE events). */
export async function AnthropicStreamCompletion(
  request: Messages_RequestBody_Type,
  provider: RoutedProvider,
  settle: genCallbackType,
  generationId: string,
  requestSignal?: AbortSignal | null,
): Promise<TranslatorStream> {
  const abort = new AbortController();
  const startedAt = Date.now();
  let providerDispatched = false;
  const rawFacts: { cacheWrite1h?: number; serviceTier?: string } = {};
  const result = createAISDKStream(
    anthropicToCanonical(request, provider),
    provider,
    requestSignal ? AbortSignal.any([abort.signal, requestSignal]) : abort.signal,
    {
      onProviderCall: () => {
        providerDispatched = true;
      },
      rawFacts,
    },
  );
  const settlement = new GenerationSettlement({
    result,
    rawFacts,
    cacheTtls: anthropicCacheTtls(request),
    providerDispatched: () => providerDispatched,
    genId: () => messageIdFor(generationId),
    onSettled: settle,
    startedAt,
  });
  let finalMessage: Messages_Response_Type | undefined;
  const stream = new ReadableStream<string>({
    async start(controller) {
      const send = (event: Messages_StreamEvent_Type) =>
        controller.enqueue(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      let buffered: Messages_StreamEvent_Type[] = [];
      let opened = false;
      const assembler = new AnthropicAssembler((event) => buffered.push(event));
      const flush = () => {
        for (const event of buffered) send(event);
        buffered = [];
      };
      // The opening event waits for the first content part: `start` parts arrive before the
      // provider responds, and emitting earlier would commit the stream before failover.
      const open = () => {
        if (opened) return;
        opened = true;
        send({
          type: "message_start",
          message: {
            id: messageIdFor(generationId),
            type: "message",
            role: "assistant",
            model: request.model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: {
              input_tokens: 0,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
              output_tokens: 0,
            },
          },
        });
      };
      try {
        for await (const part of result.stream) {
          assembler.handle(part, settlement);
          if (isContentPart(part)) open();
          flush();
        }
        open();
        assembler.closeOpen();
        const usage = anthropicUsage(await result.usage, request, rawFacts);
        finalMessage = assembleMessage(assembler, usage, request, generationId);
        flush();
        send({
          type: "message_delta",
          delta: { stop_reason: assembler.stopReason(), stop_sequence: null },
          usage,
        });
        send({ type: "message_stop" });
      } catch (error) {
        settlement.markError(error);
        await settlement.settle();
        throwStreamError(error, settlement.hasOutput);
      }
      await settlement.settle();
      controller.close();
    },
    async cancel(reason) {
      abort.abort(reason);
      await settlement.settle();
    },
  });
  return {
    stream,
    finalPayload: () => finalMessage,
  };
}

const anthropicSpec: ProtocolSpec<Messages_Response_Type> = {
  protocol: "anthropic-messages",
  errorResponse: anthropicErrorResponse,
  captureResponse: (capture, body) => capture?.outputPayload(body),
  rewriteId: (body, generationId) => {
    body.id = messageIdFor(generationId);
  },
  frame: (payload) => payload,
  streamErrorFrame: anthropicStreamErrorFrame,
  captureFinal: (capture, stream) => {
    const payload = stream.finalPayload?.();
    if (payload !== undefined) capture?.outputPayload(payload);
  },
};

/**
 * Route one Messages request over the Gateway pipeline: JSON or SSE in the Messages wire
 * format, one usage row per committed completion, capture like Chat Completions.
 */
export async function createAnthropicCompletion(
  request: Messages_RequestBody_Type,
  context: PipelineCompletionContext,
): Promise<Response> {
  const texts = anthropicSessionTexts(request);
  const session = extractRoutingSessionFromTexts(
    texts,
    context.headers,
    context.chat?.chatId,
    { workspace: context.workspaceId, secret: context.deps.config.authSecret },
    { user: request.metadata?.user_id },
  );
  return runCompletion({
    context,
    spec: anthropicSpec,
    model: request.model,
    stream: request.stream ?? false,
    serviceTier: request.service_tier,
    session,
    clientSession: explicitClientSessionId(context.headers, {
      user: request.metadata?.user_id,
    }),
    attemptNonStreaming: async (provider, settle, generationId) => ({
      ok: true,
      value: await AnthropicNonStreamingCompletion(
        request,
        provider,
        settle,
        generationId,
        context.signal,
      ),
    }),
    attemptStreaming: async (provider, settle, generationId) => ({
      ok: true,
      value: await AnthropicStreamCompletion(
        request,
        provider,
        settle,
        generationId,
        context.signal,
      ),
    }),
  });
}
