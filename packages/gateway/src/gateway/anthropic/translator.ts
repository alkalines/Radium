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
  type RawFacts,
  type TranslatorStream,
  type genCallbackType,
} from "../pipeline";
import type { SettledGeneration } from "../pipeline";
import { GatewayRequestError } from "../routable";
import { RoutingError } from "../routing/execute";
import { boundedMessage, type UpstreamFailure } from "../routing/failures";
import { extractRoutingSessionFromTexts, explicitClientSessionId } from "../routing/session";
import { mediaTypeForUrl, mediaUrl } from "../media";
import { routerReasoning, routerReplay } from "../reasoning";
import { routingOptions } from "../routing/extensions";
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

function userImagePart(block: MessagesRequestContentBlock_Type): UserPart {
  if (block.type !== "image") throw new CompletionRequestError("Expected an image block.");
  if (block.source.type === "base64") {
    if (!block.source.media_type.startsWith("image/")) {
      throw new CompletionRequestError("Image blocks require an image media type.");
    }
    return {
      type: "image",
      image: block.source.data,
      mediaType: block.source.media_type,
      ...cacheProviderOptions(block.cache_control),
    } as UserPart;
  }
  if (block.source.type === "file") {
    throw new CompletionRequestError(
      "Image file_id sources are not supported; use a URL or base64 data.",
    );
  }
  const url = mediaUrl(block.source.url);
  if (!mediaTypeForUrl(url).startsWith("image/")) {
    throw new CompletionRequestError("Image blocks require an image media type.");
  }
  return {
    type: "image",
    image: url,
    ...cacheProviderOptions(block.cache_control),
  } as UserPart;
}

function documentMediaType(block: MessagesRequestContentBlock_Type): {
  url: URL;
  mediaType: string;
  title?: string;
} {
  if (block.type !== "document") throw new CompletionRequestError("Expected a document block.");
  if (block.citations?.enabled) {
    throw new CompletionRequestError(
      "Document citations are not supported on the Messages surface.",
    );
  }
  if (block.source.type === "base64") {
    throw new CompletionRequestError(
      "Base64 documents are not supported; provide an HTTP(S) document URL.",
    );
  }
  if (block.source.type === "file") {
    throw new CompletionRequestError(
      "Document file_id sources are not supported; provide an HTTP(S) document URL.",
    );
  }
  if (block.source.type === "text") {
    throw new CompletionRequestError(
      "Inline text documents are not supported; provide an HTTP(S) document URL.",
    );
  }
  const url = mediaUrl(block.source.url);
  const mediaType = mediaTypeForUrl(url);
  const supported =
    mediaType === "application/pdf" || mediaType === "text/plain" || mediaType.startsWith("image/");
  if (!supported) {
    throw new CompletionRequestError(
      `Unsupported document media type ${mediaType}; only PDF, text and image documents are supported.`,
    );
  }
  return { url, mediaType, title: block.title };
}

function documentProviderOptions(block: MessagesRequestContentBlock_Type) {
  if (block.type !== "document") throw new CompletionRequestError("Expected a document block.");
  if (!block.cache_control && !block.context && !block.citations) return {};
  return {
    providerOptions: {
      anthropic: {
        ...(block.cache_control ? { cacheControl: block.cache_control } : {}),
        ...(block.context ? { context: block.context } : {}),
        ...(block.citations ? { citations: block.citations } : {}),
      },
      openrouter: {
        ...(block.cache_control ? { cacheControl: block.cache_control } : {}),
        ...(block.context ? { context: block.context } : {}),
        ...(block.citations ? { citations: block.citations } : {}),
      },
    },
  };
}

function userDocumentPart(block: MessagesRequestContentBlock_Type): UserPart {
  if (block.type !== "document") throw new CompletionRequestError("Expected a document block.");
  const { url, mediaType, title } = documentMediaType(block);
  return {
    type: "file",
    data: { type: "url", url },
    mediaType,
    ...(title ? { filename: title } : {}),
    ...documentProviderOptions(block),
  } as UserPart;
}
function toolContentPart(block: MessagesRequestContentBlock_Type) {
  if (block.type === "text") {
    return { type: "text", text: block.text, ...cacheProviderOptions(block.cache_control) };
  }
  if (block.type === "image") {
    if (block.source.type === "base64") {
      if (!block.source.media_type.startsWith("image/")) {
        throw new CompletionRequestError("Image blocks require an image media type.");
      }
      return {
        type: "file",
        data: { type: "data", data: block.source.data },
        mediaType: block.source.media_type,
        ...cacheProviderOptions(block.cache_control),
      };
    }
    if (block.source.type === "file") {
      throw new CompletionRequestError(
        "Image file_id sources are not supported; use a URL or base64 data.",
      );
    }
    const url = mediaUrl(block.source.url);
    const inferred = mediaTypeForUrl(url);
    if (!inferred.startsWith("image/")) {
      throw new CompletionRequestError("Image blocks require an image media type.");
    }
    return {
      type: "file",
      data: { type: "url", url },
      mediaType: inferred,
      ...cacheProviderOptions(block.cache_control),
    };
  }
  if (block.type === "document") {
    const { url, mediaType, title } = documentMediaType(block);
    return {
      type: "file",
      data: { type: "url", url },
      mediaType,
      ...(title ? { filename: title } : {}),
      ...documentProviderOptions(block),
    };
  }
  throw new CompletionRequestError(`Unsupported tool-result content block type ${block.type}.`);
}

function toolResultMessage(
  block: MessagesRequestContentBlock_Type,
  toolNamesByCallId: { get(id: string): string | undefined },
): ModelMessage {
  if (block.type !== "tool_result")
    throw new CompletionRequestError("Expected a tool_result block.");
  const content = block.content;
  const toolName = toolNamesByCallId.get(block.tool_use_id);
  if (!toolName) {
    throw new CompletionRequestError(
      `tool_result ${block.tool_use_id} has no matching tool_use in this conversation.`,
    );
  }
  const cacheOptions = cacheProviderOptions(block.cache_control);
  if (typeof content === "string" || content === undefined) {
    return {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: block.tool_use_id,
          toolName,
          output: block.is_error
            ? { type: "error-text", value: content ?? "" }
            : { type: "text", value: content ?? "" },
          ...cacheOptions,
        },
      ],
    } as ModelMessage;
  }
  const hasMedia = content.some((part) => part.type !== "text");
  if (block.is_error && hasMedia) {
    throw new CompletionRequestError(
      "Error tool results with media are not supported; the AI SDK cannot carry both an error flag and media content.",
    );
  }
  if (block.is_error) {
    const text = content.map((part) => (part.type === "text" ? part.text : "")).join("");
    return {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: block.tool_use_id,
          toolName,
          output: { type: "error-text", value: text },
          ...cacheOptions,
        },
      ],
    } as ModelMessage;
  }
  const parts = content.map((part) => toolContentPart(part));
  return {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: block.tool_use_id,
        toolName,
        output: { type: "content", value: parts },
        ...cacheOptions,
      },
    ],
  } as ModelMessage;
}

function thinkingPart(block: MessagesRequestContentBlock_Type): AssistantPart {
  if (block.type !== "thinking") throw new CompletionRequestError("Expected a thinking block.");
  const replay = routerReplay({
    signature: block.signature,
    text: block.thinking,
    format: "anthropic-claude-v1",
  });
  return {
    type: "reasoning",
    text: block.thinking,
    providerOptions: {
      ...(block.signature ? { anthropic: { signature: block.signature } } : {}),
      ...(replay.reasoning_details.length > 0 ? { openrouter: replay } : {}),
    },
  } as AssistantPart;
}

function redactedPart(block: MessagesRequestContentBlock_Type): AssistantPart {
  if (block.type !== "redacted_thinking") {
    throw new CompletionRequestError("Expected a redacted_thinking block.");
  }
  const replay = routerReplay({ redacted: block.data, format: "anthropic-claude-v1" });
  return {
    type: "reasoning",
    text: "",
    providerOptions: {
      anthropic: { redactedData: block.data },
      ...(replay.reasoning_details.length > 0 ? { openrouter: replay } : {}),
    },
  } as AssistantPart;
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
        } else if (block.type === "document") {
          pending.push(userDocumentPart(block));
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
        parts.push(thinkingPart(block));
      } else if (block.type === "redacted_thinking") {
        parts.push(redactedPart(block));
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
  add(request.cache_control);
  if (Array.isArray(request.system)) for (const block of request.system) add(block.cache_control);
  for (const message of request.messages) {
    if (typeof message.content === "string") continue;
    for (const block of message.content) {
      if (block.type === "text" || block.type === "image" || block.type === "document")
        add(block.cache_control);
      if (block.type === "tool_result") add(block.cache_control);
      const toolParts =
        block.type === "tool_result" && Array.isArray(block.content) ? block.content : [];
      for (const part of toolParts) add(part.cache_control);
    }
  }
  for (const toolDef of request.tools ?? []) add(toolDef.cache_control);
  return ttls;
}

function anthropicReasoning(request: Messages_RequestBody_Type) {
  const thinking = request.thinking;
  const exclude = request.reasoning?.exclude;
  let reasoning: CanonicalRequest["reasoning"];
  if (thinking?.type === "enabled") {
    if (thinking.budget_tokens === undefined) {
      throw new CompletionRequestError(
        "thinking budget_tokens is required when thinking is enabled.",
      );
    }
    reasoning = { enabled: true, max_tokens: thinking.budget_tokens };
  } else if (thinking?.type === "adaptive") {
    reasoning = { enabled: true };
  } else if (thinking?.type === "disabled") {
    reasoning = { enabled: false };
  } else if (request.reasoning?.max_tokens !== undefined) {
    reasoning = { enabled: true, max_tokens: request.reasoning.max_tokens };
  } else if (exclude !== undefined) {
    reasoning = { enabled: true };
  }
  if (reasoning && exclude !== undefined) reasoning = { ...reasoning, exclude };
  return reasoning;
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
  return {
    messages: anthropicToModelMessages(request),
    buildTools: () => {
      const tools: ToolSet = {};
      for (const definition of request.tools ?? []) {
        if (definition.type && definition.type !== "custom") {
          throw new CompletionRequestError(
            `Server tool type ${definition.type} is not supported on the Messages surface.`,
          );
        }
        if (!definition.name || !definition.input_schema) {
          throw new CompletionRequestError(
            "Only function tools are supported on the Messages surface.",
            true,
          );
        }
        if (Object.hasOwn(tools, definition.name)) {
          throw new CompletionRequestError(`Duplicate tool name ${definition.name}.`, true);
        }
        tools[definition.name] = tool({
          description: definition.description,
          inputSchema: jsonSchema(definition.input_schema),
          ...(definition.strict !== undefined ? { strict: definition.strict } : {}),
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
    reasoning: anthropicReasoning(request),
    reasoningEffort: request.output_config?.effort ?? request.reasoning?.effort,
    responseFormat: request.output_config?.format
      ? {
          type: "json_schema" as const,
          json_schema: {
            name: request.output_config.format.name ?? "response",
            schema: request.output_config.format.schema,
            ...(request.output_config.format.strict !== undefined
              ? { strict: request.output_config.format.strict }
              : {}),
          },
        }
      : undefined,
    cacheControl: request.cache_control,
    minP: request.min_p,
    topA: request.top_a,
    repetitionPenalty: request.repetition_penalty,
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
  | {
      kind: "thinking";
      text: string;
      signature?: string;
      signatureEmitted?: boolean;
      started?: boolean;
    }
  | { kind: "redacted"; data: string; started?: boolean }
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

function reasoningFacts(metadata: unknown) {
  const routed = routerReasoning(metadata);
  const anthropic =
    metadata && typeof metadata === "object" && "anthropic" in metadata
      ? metadata.anthropic
      : undefined;
  const anthropicSignature =
    anthropic && typeof anthropic === "object" && "signature" in anthropic
      ? anthropic.signature
      : undefined;
  const anthropicRedacted =
    anthropic && typeof anthropic === "object" && "redactedData" in anthropic
      ? anthropic.redactedData
      : undefined;
  return {
    signature: typeof anthropicSignature === "string" ? anthropicSignature : routed.signature,
    redacted: typeof anthropicRedacted === "string" ? anthropicRedacted : routed.redacted,
    encrypted: routed.encrypted,
    id: routed.id,
  };
}

/** Accumulates SDK stream parts into Messages blocks, emitting SSE events when streaming. */
class AnthropicAssembler {
  readonly blocks: BlockState[] = [];
  private readonly open = new Map<string, number>();
  finishReason: string | undefined;
  rawFinishReason: string | undefined;
  matchedStopSequence: string | undefined;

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

  /** Close every block still open, flushing any deferred reasoning block start first. */
  closeOpen() {
    for (const index of [...this.open.values()].sort((a, b) => a - b)) {
      this.startReasoningBlock(index);
      this.stopBlock(index);
    }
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
      case "finish-step":
        this.noteFinish(
          part.finishReason,
          part.rawFinishReason,
          providerField(part, "anthropic", "stopSequence"),
        );
        break;
      case "finish":
        this.noteFinish(part.finishReason, part.rawFinishReason, undefined);
        break;

      case "error": {
        settlement.markError(part.error);
        throw new CompletionStreamError(part.error, settlement.hasOutput);
      }
      default:
        break;
    }
  }

  private noteFinish(
    reason: unknown,
    rawFinishReason: string | undefined,
    stopSequence: string | undefined,
  ) {
    if (typeof reason === "string") {
      this.finishReason = reason;
    } else if (reason && typeof reason === "object") {
      const record = reason as { unified?: unknown; raw?: unknown };
      this.finishReason = typeof record.unified === "string" ? record.unified : undefined;
      if (typeof record.raw === "string") this.rawFinishReason = record.raw;
    }
    if (rawFinishReason) this.rawFinishReason = rawFinishReason;
    if (stopSequence) this.matchedStopSequence = stopSequence;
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

  private noteSignature(index: number, signature: string | undefined): boolean {
    const block = this.blockAt(index);
    if (!signature || block?.kind !== "thinking") return false;
    if (signature === block.signature && block.signatureEmitted) return false;
    block.signature = signature;
    if (!block.started) return false;
    block.signatureEmitted = true;
    this.emit?.({
      type: "content_block_delta",
      index,
      delta: { type: "signature_delta", signature },
    });
    return true;
  }

  /** Emit the deferred reasoning block start once its kind (thinking vs redacted) is decided. */
  private startReasoningBlock(index: number) {
    const block = this.blockAt(index);
    if (!block || block.kind === "text" || block.kind === "tool" || block.started) return;
    block.started = true;
    if (block.kind === "redacted") {
      this.emit?.({
        type: "content_block_start",
        index,
        content_block: { type: "redacted_thinking", data: block.data },
      });
      return;
    }
    this.emit?.({
      type: "content_block_start",
      index,
      content_block: { type: "thinking", thinking: "", signature: "" },
    });
    if (block.signature && !block.signatureEmitted) {
      block.signatureEmitted = true;
      this.emit?.({
        type: "content_block_delta",
        index,
        delta: { type: "signature_delta", signature: block.signature },
      });
    }
  }

  /** Convert a still-empty thinking block to redacted when an opaque continuation arrives. */
  private convertToRedacted(index: number, data: string | undefined): boolean {
    const block = this.blockAt(index);
    if (!data || block?.kind !== "thinking" || block.text) return false;
    this.blocks[index] = { kind: "redacted", data, started: block.started };
    return true;
  }

  private handleReasoningParts(
    part: Extract<
      TextStreamPart<ToolSet>,
      { type: "reasoning-start" | "reasoning-delta" | "reasoning-end" }
    >,
    settlement: GenerationSettlement,
  ) {
    const facts = reasoningFacts(part.providerMetadata);
    const data = facts.redacted ?? facts.encrypted;
    switch (part.type) {
      case "reasoning-start": {
        // Defer the block start until the kind is decided, so a late redacted/encrypted
        // continuation never leaves an empty thinking block on the wire.
        this.open.set(part.id, this.blocks.length);
        this.blocks.push(
          data
            ? { kind: "redacted", data }
            : { kind: "thinking", text: "", signature: facts.signature },
        );
        break;
      }
      case "reasoning-delta": {
        const index = this.open.get(part.id);
        const block = index === undefined ? undefined : this.blockAt(index);
        if (index === undefined || block?.kind !== "thinking") break;
        if (this.convertToRedacted(index, data)) break;
        if (this.noteSignature(index, facts.signature)) settlement.markOutput();
        if (!part.text || part.text === "[REDACTED]") break;
        settlement.markOutput();
        this.startReasoningBlock(index);
        block.text += part.text;
        this.emit?.({
          type: "content_block_delta",
          index,
          delta: { type: "thinking_delta", thinking: part.text },
        });
        break;
      }
      case "reasoning-end": {
        const index = this.open.get(part.id);
        if (index === undefined) break;
        if (!this.convertToRedacted(index, data)) this.noteSignature(index, facts.signature);
        this.startReasoningBlock(index);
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

  stopReason(rawFacts?: RawFacts): Messages_Response_Type["stop_reason"] {
    const raw = rawFacts?.finishReason ?? this.rawFinishReason;
    const unified = this.finishReason;
    if (raw === "model_context_window_exceeded") return "model_context_window_exceeded";
    if (raw === "stop_sequence" || rawFacts?.stopSequence || this.matchedStopSequence) {
      return "stop_sequence";
    }
    if (raw === "pause_turn") return "pause_turn";
    if (raw === "max_tokens" || unified === "length") return "max_tokens";
    if (raw === "refusal" || unified === "content-filter") return "refusal";
    if (raw === "tool_use" || unified === "tool-calls") return "tool_use";
    if (this.blocks.some((b) => b.kind === "tool")) return "tool_use";
    return "end_turn";
  }

  stopSequenceOf(rawFacts?: RawFacts): string | null {
    return rawFacts?.stopSequence ?? this.matchedStopSequence ?? null;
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
  rawFacts: RawFacts,
): Messages_Usage_Type {
  const facts = cacheFactsFromTtls(anthropicCacheTtls(request), usage, rawFacts);
  const cacheRead = usage.inputTokenDetails.cacheReadTokens ?? 0;
  const cacheWrite = usage.inputTokenDetails.cacheWriteTokens ?? 0;
  const noCache =
    usage.inputTokenDetails.noCacheTokens ??
    Math.max(0, (usage.inputTokens ?? 0) - cacheRead - cacheWrite);
  return {
    input_tokens: noCache,
    output_tokens: usage.outputTokens ?? 0,
    cache_creation_input_tokens: cacheWrite,
    cache_read_input_tokens: cacheRead,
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
  model?: string,
  rawFacts?: RawFacts,
): Messages_Response_Type {
  return {
    id: messageIdFor(generationId),
    type: "message",
    role: "assistant",
    model: model ?? request.model,
    content: assembler.content(),
    stop_reason: assembler.stopReason(rawFacts),
    stop_sequence: assembler.stopSequenceOf(rawFacts),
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
  servedModel?: string,
): Promise<Messages_Response_Type> {
  const abort = new AbortController();
  const startedAt = Date.now();
  let providerDispatched = false;
  const rawFacts: RawFacts = {};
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
    servedModel,
    rawFacts,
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
  servedModel?: string,
): Promise<TranslatorStream> {
  const abort = new AbortController();
  const startedAt = Date.now();
  let providerDispatched = false;
  const rawFacts: RawFacts = {};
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
            model: servedModel ?? request.model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: {
              input_tokens: rawFacts.inputTokens ?? 0,
              cache_creation_input_tokens: rawFacts.cacheWriteTokens ?? 0,
              cache_read_input_tokens: rawFacts.cacheReadTokens ?? 0,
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
        finalMessage = assembleMessage(
          assembler,
          usage,
          request,
          generationId,
          servedModel,
          rawFacts,
        );
        flush();
        send({
          type: "message_delta",
          delta: {
            stop_reason: assembler.stopReason(rawFacts),
            stop_sequence: assembler.stopSequenceOf(rawFacts),
          },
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
) {
  const serverTool = (request.tools ?? []).find(
    (definition) => definition.type && definition.type !== "custom",
  );
  const refusal = serverTool
    ? `Server tool type ${serverTool.type} is not supported on the Messages surface.`
    : undefined;
  const texts = anthropicSessionTexts(request);
  const session = extractRoutingSessionFromTexts(
    texts,
    context.headers,
    context.chat?.chatId,
    { workspace: context.workspaceId, secret: context.deps.config.authSecret },
    { user: request.metadata?.user_id, session_id: request.session_id },
  );
  return runCompletion({
    context,
    spec: anthropicSpec,
    model: request.model,
    stream: request.stream ?? false,
    serviceTier: request.service_tier === "standard_only" ? "default" : request.service_tier,
    ...routingOptions(request),
    ...(refusal ? { refusal } : {}),
    session,
    clientSession: explicitClientSessionId(context.headers, {
      user: request.metadata?.user_id,
      session_id: request.session_id,
    }),
    attemptNonStreaming: async (provider, settle, generationId, model) => ({
      ok: true,
      value: await AnthropicNonStreamingCompletion(
        request,
        provider,
        settle,
        generationId,
        context.signal,
        model,
      ),
    }),
    attemptStreaming: async (provider, settle, generationId, model) => ({
      ok: true,
      value: await AnthropicStreamCompletion(
        request,
        provider,
        settle,
        generationId,
        context.signal,
        model,
      ),
    }),
  });
}
