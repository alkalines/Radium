import type { JSONValue } from "@ai-sdk/provider";
import * as z from "zod";
import {
  jsonSchema,
  tool,
  type LanguageModelUsage,
  type ModelMessage,
  type TextStreamPart,
  type ToolSet,
} from "ai";

import type { RoutedProvider } from "../connector";
import { mediaTypeForUrl, mediaUrl } from "../media";

import {
  CompletionRequestError,
  CompletionStreamError,
  GenerationSettlement,
  createAISDKStream,
  runCompletion,
  throwStreamError,
  type CanonicalRequest,
  type CanonicalToolChoice,
  type CanonicalResponseFormat,
  type PipelineCompletionContext,
  type ProtocolSpec,
  type RawFacts,
  type TranslatorStream,
  type genCallbackType,
} from "../pipeline";
import { routerReasoning, routerReplay } from "../reasoning";
import { GatewayRequestError } from "../routable";
import { RoutingError } from "../routing/execute";
import { boundedMessage, type UpstreamFailure } from "../routing/failures";
import { extractRoutingSessionFromTexts, explicitClientSessionId } from "../routing/session";
import { routingOptions } from "../routing/extensions";
import {
  googleStatusName,
  type InteractionsContentBlock_Type,
  type InteractionsStep_Type,
  type Interactions_StreamEvent_Type,
  type InteractionsResponseFormatEntry_Type,
  type InteractionsToolChoice_Type,
  type Interactions_RequestBody_Type,
  type Interactions_Response_Type,
  type InteractionsUsage_Type,
} from "./types";

/** Error envelope of the Interactions surface: Google's `{ error: { message, code, status } }`. */
export function googleErrorBody(message: string, status: number) {
  return {
    error: {
      message: boundedMessage(message),
      code: status,
      status: googleStatusName(status),
    },
  };
}

/** Map a handled configuration/routing error to the Google error envelope. */
export function googleErrorResponse(error: unknown): Response | undefined {
  if (error instanceof GatewayRequestError) {
    return Response.json(googleErrorBody(error.message, error.status), {
      status: error.status,
    });
  }
  if (error instanceof RoutingError) {
    const headers = new Headers();
    if (error.retryAfterMs !== undefined) {
      headers.set("Retry-After", String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))));
    }
    return Response.json(googleErrorBody(error.message, error.status), {
      status: error.status,
      headers,
    });
  }
  return undefined;
}

/** Framed Google `error` event for a failure after output started (never retried). */
export function googleStreamErrorFrame(failure: UpstreamFailure, _providerSlug: string): string {
  const status = failure.status ?? (failure.kind === "empty_stream" ? 502 : 503);
  const event: Interactions_StreamEvent_Type = {
    event_type: "error",
    error: {
      message: boundedMessage(failure.message),
      code: status,
      status: googleStatusName(status),
    },
  };
  return `event: error\ndata: ${JSON.stringify(event)}\n\n`;
}

// The installed Interactions SDK translates image/video deltas to files but passes
// audio and document deltas only as raw events. Do not drop these modalities.
const additionalMedia = z.object({
  event_type: z.literal("step.delta"),
  delta: z.object({
    type: z.enum(["audio", "document"]),
    mime_type: z.string().optional(),
    data: z.string().optional(),
    uri: z.string().optional(),
  }),
});

function frameEvent(event: Interactions_StreamEvent_Type): string {
  return `event: ${event.event_type}\ndata: ${JSON.stringify(event)}\n\n`;
}

type UserPart = Extract<Extract<ModelMessage, { role: "user" }>["content"], unknown[]>[number];
type AssistantPart = Extract<
  Extract<ModelMessage, { role: "assistant" }>["content"],
  unknown[]
>[number];

function contentBlocksText(
  blocks: InteractionsContentBlock_Type[] | undefined,
): string | undefined {
  if (!blocks) return undefined;
  const text = blocks
    .filter((block) => block.type === "text")
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("");
  return text || undefined;
}

const mediaFallbacks: { [kind: string]: string } = {
  audio: "audio/mpeg",
  video: "video/mp4",
  document: "application/pdf",
  image: "image/png",
};

type MediaBlock = {
  type: "image" | "audio" | "video" | "document";
  data?: string;
  mime_type?: string;
  uri?: string;
};

function assertImageBlock(block: MediaBlock) {
  if (block.mime_type && !block.mime_type.startsWith("image/")) {
    throw new CompletionRequestError("Image blocks require an image media type.");
  }
  if (block.data?.startsWith("data:")) {
    throw new CompletionRequestError("Image data must be raw base64, not a data URL.");
  }
}

function filePart(block: MediaBlock): { type: "file"; data: string | URL; mediaType: string } {
  if (block.type === "image") assertImageBlock(block);
  if (block.uri) {
    const url = mediaUrl(block.uri);
    return {
      type: "file",
      data: url,
      mediaType:
        block.mime_type ?? mediaTypeForUrl(url, mediaFallbacks[block.type] ?? "application/pdf"),
    };
  }
  if (block.data && block.type === "image") {
    return { type: "file", data: block.data, mediaType: block.mime_type ?? "image/png" };
  }
  if (block.data) {
    throw new CompletionRequestError(
      block.type + " blocks require a uri; inline data is not supported on this surface.",
    );
  }
  throw new CompletionRequestError(block.type + " blocks require data or a uri.");
}

function userParts(blocks: InteractionsContentBlock_Type[] | undefined): UserPart[] {
  const parts: UserPart[] = [];
  for (const block of blocks ?? []) {
    if (block.type === "text") {
      parts.push({ type: "text", text: block.text });
    } else if (block.type === "image") {
      assertImageBlock(block);
      if (block.data) {
        parts.push({ type: "image", image: block.data, mediaType: block.mime_type } as UserPart);
      } else if (block.uri) {
        parts.push({ type: "image", image: mediaUrl(block.uri) } as UserPart);
      } else {
        throw new CompletionRequestError("Image blocks require data or a uri.");
      }
    } else {
      parts.push(filePart(block) as UserPart);
    }
  }
  return parts;
}

function systemText(request: Interactions_RequestBody_Type): string | undefined {
  const system = request.system_instruction;
  if (typeof system === "string") return system || undefined;
  const blocks = Array.isArray(system) ? system : system?.content;
  if (!blocks) return undefined;
  if (blocks.some((block) => block.type !== "text")) {
    throw new CompletionRequestError(
      "Media in system_instruction is not supported on this surface.",
    );
  }
  return contentBlocksText(blocks);
}

/** First system/user/assistant texts of an Interactions request, for the session hash fallback. */
export function interactionsSessionTexts(request: Interactions_RequestBody_Type) {
  let user: string | undefined;
  let assistant: string | undefined;
  if (typeof request.input === "string") {
    user = request.input || undefined;
  } else {
    for (const item of request.input) {
      if (item.type === "user_input") {
        user ??= contentBlocksText(item.content);
      } else if (item.type === "text") {
        user ??= item.text || undefined;
      } else if (item.type === "model_output") {
        assistant ??= contentBlocksText(item.content);
      }
    }
  }
  return { system: systemText(request), user, assistant };
}

type ToolContentPart =
  | { type: "text"; text: string }
  | {
      type: "file";
      data: { type: "url"; url: URL } | { type: "data"; data: string };
      mediaType: string;
    };

type FunctionResultItem = { result?: unknown; is_error?: boolean; signature?: string };

function resultBlocks(result: unknown[]): InteractionsContentBlock_Type[] {
  const blocks: InteractionsContentBlock_Type[] = [];
  for (const entry of result) {
    if (!entry || typeof entry !== "object") {
      throw new CompletionRequestError("function_result content blocks must be objects.");
    }
    const block = entry as { [key: string]: unknown };
    const kind = block.type;
    if (kind === "text") {
      if (typeof block.text !== "string") {
        throw new CompletionRequestError("function_result text blocks require text.");
      }
      blocks.push({ type: "text", text: block.text });
    } else if (kind === "image" || kind === "audio" || kind === "video" || kind === "document") {
      if (block.data !== undefined && typeof block.data !== "string") {
        throw new CompletionRequestError("function_result media blocks require string data.");
      }
      if (block.uri !== undefined && typeof block.uri !== "string") {
        throw new CompletionRequestError("function_result media blocks require a string uri.");
      }
      if (block.mime_type !== undefined && typeof block.mime_type !== "string") {
        throw new CompletionRequestError(
          "function_result media blocks require a string mime_type.",
        );
      }
      blocks.push({
        type: kind,
        data: block.data as string | undefined,
        mime_type: block.mime_type as string | undefined,
        uri: block.uri as string | undefined,
      });
    } else {
      throw new CompletionRequestError("Unsupported function_result content block type.");
    }
  }
  return blocks;
}

function toolResultOutput(item: FunctionResultItem) {
  const result = item.result;
  type Output =
    | { type: "text" | "error-text"; value: string }
    | { type: "content"; value: ToolContentPart[] };
  let output: Output;
  if (typeof result === "string" || result === undefined) {
    output = { type: "text", value: result ?? "" };
  } else if (Array.isArray(result)) {
    const blocks = resultBlocks(result);
    if (blocks.every((block) => block.type === "text")) {
      output = { type: "text", value: contentBlocksText(blocks) ?? "" };
    } else {
      const value: ToolContentPart[] = blocks.map((block) => {
        if (block.type === "text") return { type: "text", text: block.text };
        const part = filePart(block);
        return {
          type: "file",
          data:
            part.data instanceof URL
              ? { type: "url", url: part.data }
              : { type: "data", data: part.data },
          mediaType: part.mediaType,
        };
      });
      output = { type: "content", value };
    }
  } else {
    output = { type: "text", value: JSON.stringify(result) };
  }
  if (item.is_error) {
    if (output.type === "content" && output.value.some((part) => part.type !== "text")) {
      throw new CompletionRequestError(
        "Error function results cannot carry media content on this surface.",
      );
    }
    const text =
      output.type === "content"
        ? output.value.map((part) => (part.type === "text" ? part.text : "")).join("")
        : output.value;
    return { type: "error-text", value: text };
  }
  return output;
}

type ThoughtItem = {
  signature?: string;
  encrypted?: string;
  redacted?: string;
  id?: string;
  summary?: { type: string; text: string }[];
};

function thoughtAssistantPart(item: ThoughtItem): AssistantPart {
  const text = (item.summary ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
  const replay = routerReplay({
    signature: item.signature,
    encrypted: item.encrypted,
    redacted: item.redacted,
    id: item.id,
    text,
    format: item.signature && !item.encrypted && !item.redacted ? "google-gemini-v1" : undefined,
  });
  return {
    type: "reasoning",
    text,
    providerOptions: {
      ...(item.signature ? { google: { signature: item.signature } } : {}),
      ...(replay.reasoning_details.length > 0 ? { openrouter: replay } : {}),
    },
  } as AssistantPart;
}

function functionResultMessage(
  item: FunctionResultItem & { call_id?: string; id?: string; name?: string },
  toolNamesByCallId: Map<string, string>,
) {
  const callId = item.call_id ?? item.id;
  if (!callId) {
    throw new CompletionRequestError("function_result steps require a call_id.");
  }
  return {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: callId,
        toolName: item.name ?? toolNamesByCallId.get(callId) ?? callId,
        output: toolResultOutput(item),
        ...(item.signature ? { providerOptions: { google: { signature: item.signature } } } : {}),
      },
    ],
  } as ModelMessage;
}

/** Convert an Interactions request body into canonical model messages. */
export function interactionsToModelMessages(
  request: Interactions_RequestBody_Type,
): ModelMessage[] {
  const toolNamesByCallId = new Map<string, string>();
  const messages: ModelMessage[] = [];
  const system = systemText(request);
  if (system) messages.push({ role: "system", content: system });
  if (typeof request.input === "string") {
    messages.push({ role: "user", content: request.input });
    return messages;
  }

  let pendingUser: UserPart[] = [];
  let pendingAssistant: AssistantPart[] = [];
  const flushUser = () => {
    if (pendingUser.length > 0) {
      messages.push({ role: "user", content: [...pendingUser] });
      pendingUser = [];
    }
  };
  const flushAssistant = () => {
    if (pendingAssistant.length > 0) {
      messages.push({ role: "assistant", content: [...pendingAssistant] } as ModelMessage);
      pendingAssistant = [];
    }
  };

  for (const item of request.input) {
    if (
      item.type === "text" ||
      item.type === "image" ||
      item.type === "audio" ||
      item.type === "video" ||
      item.type === "document"
    ) {
      flushAssistant();
      pendingUser.push(...userParts([item]));
    } else if (item.type === "user_input") {
      flushAssistant();
      flushUser();
      const parts = userParts(item.content);
      messages.push({ role: "user", content: parts.length > 0 ? parts : "" });
    } else if (item.type === "model_output") {
      flushUser();
      for (const block of item.content ?? []) {
        if (block.type === "text") {
          pendingAssistant.push({ type: "text", text: block.text });
        } else {
          pendingAssistant.push(filePart(block) as AssistantPart);
        }
      }
    } else if (item.type === "thought") {
      flushUser();
      pendingAssistant.push(thoughtAssistantPart(item));
    } else if (item.type === "function_call") {
      flushUser();
      toolNamesByCallId.set(item.id, item.name);
      pendingAssistant.push({
        type: "tool-call",
        toolCallId: item.id,
        toolName: item.name,
        input: item.arguments ?? {},
        ...(item.signature ? { providerOptions: { google: { signature: item.signature } } } : {}),
      } as AssistantPart);
    } else if (item.type === "function_result") {
      flushAssistant();
      flushUser();
      messages.push(functionResultMessage(item, toolNamesByCallId));
    } else {
      throw new CompletionRequestError(`Unsupported input step type ${item.type}.`);
    }
  }
  flushUser();
  flushAssistant();
  return messages;
}

function interactionsReasoning(request: Interactions_RequestBody_Type) {
  const generation = request.generation_config;
  const thinking = generation?.thinking_config;
  const level = generation?.thinking_level ?? thinking?.thinking_level;
  const exclude = thinking?.include_thoughts === false;
  if (thinking?.thinking_budget !== undefined) {
    return {
      enabled: thinking.thinking_budget > 0,
      max_tokens: thinking.thinking_budget,
      ...(exclude ? { exclude: true } : {}),
    };
  }
  if (level) return { effort: level, ...(exclude ? { exclude: true } : {}) };
  if (exclude) return { exclude: true };
  return undefined;
}

function interactionsToolChoice(
  choice: InteractionsToolChoice_Type | undefined,
): CanonicalToolChoice | undefined {
  if (choice === undefined) return undefined;
  if (choice === "auto") return "auto";
  if (choice === "any") return "required";
  if (choice === "none") return "none";
  const allowed = choice.allowed_tools;
  if (!["validated", "valid", "auto", "any"].includes(allowed.mode)) {
    throw new CompletionRequestError(
      "Unsupported tool_choice allowed_tools mode " + allowed.mode + ".",
    );
  }
  if (allowed.tools.length !== 1) {
    throw new CompletionRequestError(
      "tool_choice allowed_tools with more than one tool is not supported on this surface.",
    );
  }
  return { type: "tool", toolName: allowed.tools[0]! };
}

function googleFormatEntry(entry: InteractionsResponseFormatEntry_Type) {
  const out: { [key: string]: JSONValue } = { type: entry.type };
  if ("mime_type" in entry && entry.mime_type) out.mimeType = entry.mime_type;
  if (entry.type === "text" && entry.schema) {
    out.schema = entry.schema as JSONValue;
    out.mimeType ??= "application/json";
  }
  if (entry.type === "image") {
    if (entry.aspect_ratio) out.aspectRatio = entry.aspect_ratio;
    if (entry.image_size) out.imageSize = entry.image_size;
    if (entry.background) out.background = entry.background;
  }
  if (entry.type === "video") {
    if (entry.aspect_ratio) out.aspectRatio = entry.aspect_ratio;
    if (entry.resolution) out.resolution = entry.resolution;
    if (entry.duration) out.duration = entry.duration;
    if (entry.delivery) out.delivery = entry.delivery;
    if (entry.gcs_uri) out.gcsUri = entry.gcs_uri;
  }
  return out;
}

function interactionsResponseFormat(request: Interactions_RequestBody_Type) {
  let entries: InteractionsResponseFormatEntry_Type[] = [];
  if (Array.isArray(request.response_format)) entries = request.response_format;
  else if (request.response_format) entries = [request.response_format];
  // Output.object buffers partial JSON until parseable, reordering text around media.
  // Let the native provider apply mixed formats in the client's original order instead.
  if (
    entries.length > 1 ||
    entries.some((entry) => entry.type !== "text") ||
    request.response_modalities?.some((type) => type !== "text")
  ) {
    return { responseFormat: undefined, nativeEntries: entries.map(googleFormatEntry) };
  }
  const textEntry = entries.find((entry) => entry.type === "text");
  let responseFormat: CanonicalResponseFormat | undefined;
  if (textEntry?.type === "text" && textEntry.schema) {
    responseFormat = {
      type: "json_schema",
      json_schema: {
        name: textEntry.name ?? "response",
        description: textEntry.description,
        schema: textEntry.schema,
        strict: textEntry.strict,
      },
    };
  } else if (textEntry?.type === "text" && textEntry.mime_type === "application/json") {
    responseFormat = { type: "json_object" };
  } else if (textEntry) {
    responseFormat = { type: "text" };
  }
  return { responseFormat, nativeEntries: [] };
}

function buildInteractionsTools(request: Interactions_RequestBody_Type): ToolSet {
  const tools: ToolSet = {};
  for (const definition of request.tools ?? []) {
    if (definition.type !== "function" || !definition.name) {
      throw new CompletionRequestError(
        "Only function tools are supported on the Interactions surface.",
        true,
      );
    }
    tools[definition.name] = tool({
      description: definition.description,
      inputSchema: jsonSchema(definition.parameters ?? { type: "object", properties: {} }),
      strict: definition.strict,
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
}

function interactionsGoogleOptions(
  request: Interactions_RequestBody_Type,
  nativeEntries: { [key: string]: JSONValue }[],
) {
  const options: { [key: string]: JSONValue } = {};
  const summaries = request.generation_config?.thinking_summaries;
  if (summaries) options.thinkingSummaries = summaries;
  if (request.response_modalities) options.responseModalities = [...request.response_modalities];
  if (nativeEntries.length > 0) options.responseFormat = nativeEntries;
  return Object.keys(options).length > 0 ? options : undefined;
}

/** Convert an Interactions request for one routed attempt into the canonical pipeline request. */
export function interactionsToCanonical(request: Interactions_RequestBody_Type): CanonicalRequest {
  const generation = request.generation_config;
  const thinking = generation?.thinking_config;
  const thinkingLevel = generation?.thinking_level ?? thinking?.thinking_level;
  const format = interactionsResponseFormat(request);
  const googleOptions = interactionsGoogleOptions(request, format.nativeEntries);
  return {
    messages: interactionsToModelMessages(request),
    buildTools: () => buildInteractionsTools(request),
    maxOutputTokens: generation?.max_output_tokens,
    stopSequences: generation?.stop_sequences,
    temperature: generation?.temperature,
    topP: generation?.top_p,
    topK: generation?.top_k,
    seed: generation?.seed,
    toolChoice: interactionsToolChoice(generation?.tool_choice ?? request.tool_choice),
    reasoning: interactionsReasoning(request),
    reasoningEffort: thinkingLevel,
    serviceTier: request.service_tier === "standard" ? "default" : request.service_tier,
    minP: request.min_p,
    topA: request.top_a,
    repetitionPenalty: request.repetition_penalty,
    responseFormat: format.responseFormat,
    googleOptions,
    explicitCaching: (request.tools ?? []).some((definition) => definition.cache_control),
    present: {
      stop: generation?.stop_sequences != null,
      topK: generation?.top_k != null,
      seed: generation?.seed != null,
      presencePenalty: false,
      frequencyPenalty: false,
    },
  };
}

type OutputContent =
  | { type: "text"; text: string }
  | {
      type: "image" | "audio" | "video" | "document";
      data?: string;
      mime_type?: string;
      uri?: string;
    };

type BlockState =
  | {
      kind: "thought";
      text: string;
      signature?: string;
      encrypted?: string;
      redacted?: string;
      reasoningId?: string;
    }
  | { kind: "model_output"; content: OutputContent[] }
  | {
      kind: "function";
      id: string;
      name: string;
      argsText: string;
      input?: unknown;
      signature?: string;
    };

function providerField(
  part: TextStreamPart<ToolSet>,
  provider: string,
  field: string,
): string | undefined {
  const metadata = "providerMetadata" in part ? part.providerMetadata : undefined;
  const value = metadata?.[provider]?.[field];
  return typeof value === "string" ? value : undefined;
}

function thoughtSignature(part: TextStreamPart<ToolSet>): string | undefined {
  const metadata = "providerMetadata" in part ? part.providerMetadata : undefined;
  return (
    providerField(part, "google", "signature") ??
    providerField(part, "anthropic", "signature") ??
    routerReasoning(metadata).signature
  );
}
function reasoningContinuation(part: TextStreamPart<ToolSet>) {
  const metadata = "providerMetadata" in part ? part.providerMetadata : undefined;
  const routed = routerReasoning(metadata);
  return {
    signature:
      providerField(part, "google", "signature") ??
      providerField(part, "anthropic", "signature") ??
      routed.signature,
    encrypted: providerField(part, "openai", "reasoningEncryptedContent") ?? routed.encrypted,
    redacted: providerField(part, "anthropic", "redactedData") ?? routed.redacted,
    reasoningId: routed.id,
  };
}

/** Accumulates SDK stream parts into Interaction steps, emitting step events when streaming. */
class InteractionsAssembler {
  readonly blocks: BlockState[] = [];
  private readonly open = new Map<string, number>();
  finishReason: string | undefined;

  constructor(private readonly emit?: (event: Interactions_StreamEvent_Type) => void) {}

  providerMetadata: unknown;

  private step(block: BlockState): InteractionsStep_Type {
    if (block.kind === "thought") {
      return {
        type: "thought",
        ...(block.signature ? { signature: block.signature } : {}),
        ...(block.encrypted ? { encrypted: block.encrypted } : {}),
        ...(block.redacted ? { redacted: block.redacted } : {}),
        ...(block.reasoningId ? { id: block.reasoningId } : {}),
        ...(block.text ? { summary: [{ type: "text" as const, text: block.text }] } : {}),
      };
    }
    if (block.kind === "model_output") {
      return {
        type: "model_output",
        content: block.content.length > 0 ? block.content : [{ type: "text", text: "" }],
      };
    }
    return {
      type: "function_call",
      id: block.id,
      name: block.name,
      arguments: toolArguments(block),
      ...(block.signature ? { signature: block.signature } : {}),
    };
  }

  steps(): InteractionsStep_Type[] {
    return this.blocks.map((block) => this.step(block));
  }

  private openBlock(key: string, block: BlockState) {
    const index = this.blocks.length;
    this.blocks.push(block);
    this.open.set(key, index);
    let step: Interactions_StreamEvent_Type & { event_type: "step.start" } extends never
      ? never
      : Extract<Interactions_StreamEvent_Type, { event_type: "step.start" }>["step"];
    if (block.kind === "function") {
      step = {
        type: "function_call",
        id: block.id,
        name: block.name,
        arguments: {},
        signature: block.signature,
      };
    } else if (block.kind === "thought") {
      step = { type: "thought" };
    } else {
      step = { type: "model_output" };
    }
    this.emit?.({ event_type: "step.start", index, step });
    return index;
  }

  private stopBlock(index: number) {
    this.emit?.({ event_type: "step.stop", index });
  }

  /** Close every step still open (streaming only emits their stop events). */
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
      case "raw": {
        const raw = part.rawValue;
        if (!raw || typeof raw !== "object" || !("delta" in raw)) break;
        const { delta } = raw;
        if (
          !delta ||
          typeof delta !== "object" ||
          !("type" in delta) ||
          (delta.type !== "audio" && delta.type !== "document")
        )
          break;
        const media = additionalMedia.safeParse(raw);
        if (media.success && (media.data.delta.data || media.data.delta.uri)) {
          this.appendOutputMedia(media.data.delta, settlement);
        }
        break;
      }
      case "file":
        this.handleFilePart(part, settlement);
        break;
      case "custom":
        this.handleCustomPart(part, settlement);
        break;
      case "finish": {
        this.providerMetadata = "providerMetadata" in part ? part.providerMetadata : undefined;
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
    part: { type: "text-start" | "text-delta" | "text-end"; id: string; text?: string },
    settlement: GenerationSettlement,
  ) {
    switch (part.type) {
      case "text-start":
        this.openBlock(part.id, { kind: "model_output", content: [] });
        break;
      case "text-delta": {
        const index = this.open.get(part.id);
        const block = index === undefined ? undefined : this.blocks[index];
        if (block?.kind !== "model_output" || !part.text) break;
        settlement.markOutput();
        const last = block.content[block.content.length - 1];
        if (last?.type === "text") last.text += part.text;
        else block.content.push({ type: "text", text: part.text });
        this.emit?.({
          event_type: "step.delta",
          index: index!,
          delta: { type: "text", text: part.text },
        });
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

  private appendOutputMedia(content: OutputContent, settlement: GenerationSettlement) {
    settlement.markOutput();
    let index = [...this.open.values()].find((i) => this.blocks[i]?.kind === "model_output");
    let key = "";
    if (index === undefined) {
      key = "file:" + String(this.blocks.length);
      index = this.openBlock(key, { kind: "model_output", content: [] });
    }
    const block = this.blocks[index]!;
    if (block.kind !== "model_output") return;
    block.content.push(content);
    this.emit?.({
      event_type: "step.delta",
      index,
      delta: content,
    } as Interactions_StreamEvent_Type);
    if (key) {
      this.stopBlock(index);
      this.open.delete(key);
    }
  }

  private handleFilePart(
    part: { type: "file"; file: { base64: string; mediaType: string } },
    settlement: GenerationSettlement,
  ) {
    const mediaType = part.file.mediaType;
    const top = mediaType.split("/")[0];
    const kind = top === "image" || top === "video" || top === "audio" ? top : "document";
    this.appendOutputMedia(
      { type: kind, data: part.file.base64, mime_type: mediaType },
      settlement,
    );
  }

  private handleCustomPart(
    part: {
      type: "custom";
      kind: string;
      providerMetadata?: { [provider: string]: { [field: string]: unknown } };
    },
    settlement: GenerationSettlement,
  ) {
    if (part.kind !== "google.media_url") return;
    const google = part.providerMetadata?.google;
    const uri = typeof google?.uri === "string" ? google.uri : undefined;
    if (!uri) return;
    const declared = typeof google?.mediaType === "string" ? google.mediaType : undefined;
    const parsed = URL.parse(uri);
    if (!parsed) return;
    const mediaType = declared ?? mediaTypeForUrl(parsed, "application/octet-stream");
    const top = mediaType.split("/")[0];
    const kind = top === "image" || top === "video" || top === "audio" ? top : "document";
    this.appendOutputMedia({ type: kind, uri, mime_type: mediaType }, settlement);
  }

  private handleReasoningParts(
    part: Extract<
      TextStreamPart<ToolSet>,
      { type: "reasoning-start" | "reasoning-delta" | "reasoning-end" }
    >,
    settlement: GenerationSettlement,
  ) {
    switch (part.type) {
      case "reasoning-start":
        this.openBlock(part.id, { kind: "thought", text: "", ...reasoningContinuation(part) });
        break;
      case "reasoning-delta": {
        const index = this.open.get(part.id);
        const block = index === undefined ? undefined : this.blocks[index];
        if (block?.kind !== "thought" || !part.text || part.text === "[REDACTED]") break;
        settlement.markOutput();
        block.text += part.text;
        this.emit?.({
          event_type: "step.delta",
          index: index!,
          delta: {
            type: "thought_summary",
            content: { type: "text", text: part.text },
          },
        });
        break;
      }
      case "reasoning-end": {
        const index = this.open.get(part.id);
        const block = index === undefined ? undefined : this.blocks[index];
        if (index === undefined || block?.kind !== "thought") break;
        const cont = reasoningContinuation(part);
        if (cont.signature) block.signature = cont.signature;
        if (cont.encrypted) block.encrypted = cont.encrypted;
        if (cont.redacted) block.redacted = cont.redacted;
        if (cont.reasoningId) block.reasoningId = cont.reasoningId;
        if (block.signature) {
          this.emit?.({
            event_type: "step.delta",
            index,
            delta: { type: "thought_signature", signature: block.signature },
          });
        }
        this.stopBlock(index);
        this.open.delete(part.id);
        break;
      }
    }
  }

  private emitSignatureDelta(index: number, signature: string | undefined) {
    if (!signature) return;
    this.emit?.({
      event_type: "step.delta",
      index,
      delta: { type: "arguments_delta", arguments: "", signature },
    });
  }

  private handleToolParts(
    part: Extract<
      TextStreamPart<ToolSet>,
      { type: "tool-input-start" | "tool-input-delta" | "tool-call" }
    >,
    settlement: GenerationSettlement,
  ) {
    switch (part.type) {
      case "tool-input-start":
        this.openBlock(part.id, {
          kind: "function",
          id: part.id,
          name: part.toolName,
          argsText: "",
          signature: thoughtSignature(part),
        });
        break;
      case "tool-input-delta": {
        const index = this.open.get(part.id);
        const block = index === undefined ? undefined : this.blocks[index];
        if (block?.kind !== "function") break;
        if (part.delta) settlement.markOutput();
        block.argsText += part.delta;
        if (part.delta) {
          this.emit?.({
            event_type: "step.delta",
            index: index!,
            delta: { type: "arguments_delta", arguments: part.delta },
          });
        }
        break;
      }
      case "tool-call": {
        settlement.markOutput();
        const text = typeof part.input === "string" ? part.input : JSON.stringify(part.input ?? {});
        const index = this.open.get(part.toolCallId);
        if (index !== undefined) {
          const block = this.blocks[index];
          if (block?.kind === "function") {
            block.input = part.input;
            block.signature = thoughtSignature(part) ?? block.signature;
            if (!block.argsText) {
              block.argsText = text;
              this.emit?.({
                event_type: "step.delta",
                index,
                delta: { type: "arguments_delta", arguments: text, signature: block.signature },
              });
            } else {
              this.emitSignatureDelta(index, block.signature);
            }
          }
          this.stopBlock(index);
          this.open.delete(part.toolCallId);
        } else {
          const at = this.openBlock(part.toolCallId, {
            kind: "function",
            id: part.toolCallId,
            name: part.toolName,
            argsText: text,
            input: part.input,
            signature: thoughtSignature(part),
          });
          this.emit?.({
            event_type: "step.delta",
            index: at,
            delta: { type: "arguments_delta", arguments: text, signature: thoughtSignature(part) },
          });
          this.stopBlock(at);
          this.open.delete(part.toolCallId);
        }
        break;
      }
    }
  }
}

function toolArguments(block: Extract<BlockState, { kind: "function" }>): Record<string, unknown> {
  if (block.input && typeof block.input === "object" && !Array.isArray(block.input)) {
    return block.input as Record<string, unknown>;
  }
  try {
    const parsed: unknown = JSON.parse(block.argsText || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function modalityTokens(value: unknown): { modality: string; tokens: number }[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: { modality: string; tokens: number }[] = [];
  for (const entry of value) {
    if (entry && typeof entry === "object") {
      const record = entry as { [key: string]: unknown };
      if (typeof record.modality === "string" && typeof record.tokens === "number") {
        out.push({ modality: record.modality, tokens: record.tokens });
      }
    }
  }
  return out.length > 0 ? out : undefined;
}

function usageBreakdown(raw: { [key: string]: unknown }, providerMetadata?: unknown) {
  const out: {
    total_tool_use_tokens?: number;
    input_tokens_by_modality?: { modality: string; tokens: number }[];
    output_tokens_by_modality?: { modality: string; tokens: number }[];
    cached_tokens_by_modality?: { modality: string; tokens: number }[];
    tool_use_tokens_by_modality?: { modality: string; tokens: number }[];
  } = {};
  if (typeof raw.total_tool_use_tokens === "number") {
    out.total_tool_use_tokens = raw.total_tool_use_tokens;
  }
  const inputByModality = modalityTokens(raw.input_tokens_by_modality);
  if (inputByModality) out.input_tokens_by_modality = inputByModality;
  const cachedByModality = modalityTokens(raw.cached_tokens_by_modality);
  if (cachedByModality) out.cached_tokens_by_modality = cachedByModality;
  const toolByModality = modalityTokens(raw.tool_use_tokens_by_modality);
  if (toolByModality) out.tool_use_tokens_by_modality = toolByModality;
  let outputByModality = modalityTokens(raw.output_tokens_by_modality);
  if (!outputByModality) {
    const meta: unknown = providerMetadata;
    const metaRecord =
      meta && typeof meta === "object" ? (meta as { [key: string]: unknown }) : undefined;
    const googleMeta: unknown = metaRecord?.google;
    const googleRecord =
      googleMeta && typeof googleMeta === "object"
        ? (googleMeta as { [key: string]: unknown })
        : undefined;
    const byModality: unknown = googleRecord?.outputTokensByModality;
    if (byModality && typeof byModality === "object") {
      outputByModality = Object.entries(byModality as { [key: string]: unknown })
        .filter((entry): entry is [string, number] => typeof entry[1] === "number")
        .map(([modality, tokens]) => ({ modality, tokens }));
    }
  }
  if (outputByModality && outputByModality.length > 0) {
    out.output_tokens_by_modality = outputByModality;
  }
  return out;
}

function interactionsUsage(
  usage: LanguageModelUsage,
  providerMetadata?: unknown,
): InteractionsUsage_Type {
  const input = usage.inputTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  const reasoning = usage.outputTokenDetails.reasoningTokens;
  const cached = usage.inputTokenDetails.cacheReadTokens;
  const raw = usage.raw ?? {};
  const rawNum = (key: string) => (typeof raw[key] === "number" ? (raw[key] as number) : undefined);
  const thought = rawNum("total_thought_tokens") ?? reasoning;
  const textOutput =
    rawNum("total_output_tokens") ??
    usage.outputTokenDetails.textTokens ??
    Math.max(0, output - (thought ?? 0));
  const totalInput = rawNum("total_input_tokens") ?? input;
  const totalCached = rawNum("total_cached_tokens") ?? cached;
  return {
    total_tokens: rawNum("total_tokens") ?? usage.totalTokens ?? totalInput + output,
    total_input_tokens: totalInput,
    total_output_tokens: textOutput,
    ...(totalCached != null ? { total_cached_tokens: totalCached } : {}),
    ...(thought != null ? { total_thought_tokens: thought } : {}),
    ...usageBreakdown(raw, providerMetadata),
  };
}

function buildInteraction(
  assembler: InteractionsAssembler,
  args: {
    request: Interactions_RequestBody_Type;
    generationId: string;
    startedAt: number;
    usage: InteractionsUsage_Type | null;
    servedModel?: string;
    rawFacts?: RawFacts;
  },
): Interactions_Response_Type {
  const now = new Date(args.startedAt).toISOString();
  const rawTier = args.rawFacts?.serviceTier ?? args.request.service_tier;
  const tier = rawTier === "default" ? "standard" : rawTier;
  const hasFunction = assembler.blocks.some((block) => block.kind === "function");
  let status = "completed";
  if (assembler.finishReason === "length") status = "incomplete";
  else if (assembler.finishReason === "error") status = "failed";
  else if (assembler.finishReason === "tool-calls" || hasFunction) status = "requires_action";
  return {
    id: args.generationId,
    object: "interaction",
    model: args.servedModel ?? args.request.model,
    status,
    created: now,
    updated: now,
    steps: assembler.steps(),
    usage: args.usage,
    ...(tier ? { service_tier: tier } : {}),
    ...(args.request.response_modalities
      ? { response_modalities: [...args.request.response_modalities] }
      : {}),
  };
}

function runAttempts(
  request: Interactions_RequestBody_Type,
  provider: RoutedProvider,
  settle: genCallbackType,
  generationId: string,
  requestSignal: AbortSignal | null | undefined,
) {
  const abort = new AbortController();
  const startedAt = Date.now();
  let providerDispatched = false;
  const rawFacts: RawFacts = {};
  const result = createAISDKStream(
    interactionsToCanonical(request),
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
    cacheTtls: new Set(
      (request.tools ?? []).flatMap((tool) =>
        tool.cache_control ? [tool.cache_control.ttl ?? "5m"] : [],
      ),
    ),
    providerDispatched: () => providerDispatched,
    genId: () => generationId,
    onSettled: settle,
    startedAt,
  });
  return { abort, startedAt, result, settlement, rawFacts };
}

/** Adapt an Interactions request to a non-streaming Interaction using the AI SDK. */
export async function InteractionsNonStreamingCompletion(
  request: Interactions_RequestBody_Type,
  provider: RoutedProvider,
  settle: genCallbackType,
  generationId: string,
  requestSignal?: AbortSignal | null,
  servedModel?: string,
) {
  const { result, settlement, startedAt, rawFacts } = runAttempts(
    request,
    provider,
    settle,
    generationId,
    requestSignal,
  );
  const assembler = new InteractionsAssembler();
  try {
    for await (const part of result.stream) assembler.handle(part, settlement);
  } catch (error) {
    settlement.markError(error);
    await settlement.settle();
    throwStreamError(error, settlement.hasOutput);
  }
  const interaction = buildInteraction(assembler, {
    request,
    generationId,
    startedAt,
    usage: interactionsUsage(await result.usage, assembler.providerMetadata),
    servedModel,
    rawFacts,
  });
  await settlement.settle();
  return interaction;
}

/** Adapt an Interactions request to a streaming Interaction (step events). */
export async function InteractionsStreamCompletion(
  request: Interactions_RequestBody_Type,
  provider: RoutedProvider,
  settle: genCallbackType,
  generationId: string,
  requestSignal?: AbortSignal | null,
  servedModel?: string,
): Promise<TranslatorStream> {
  const { abort, result, settlement, startedAt, rawFacts } = runAttempts(
    request,
    provider,
    settle,
    generationId,
    requestSignal,
  );
  let finalInteraction: Interactions_Response_Type | undefined;
  const stream = new ReadableStream<string>({
    async start(controller) {
      let buffered: Interactions_StreamEvent_Type[] = [];
      let opened = false;
      const assembler = new InteractionsAssembler((event) => buffered.push(event));
      const flush = () => {
        for (const event of buffered) controller.enqueue(frameEvent(event));
        buffered = [];
      };
      // The opening event waits for the first content part: `start` parts arrive before the
      // provider responds, and emitting earlier would commit the stream before failover.
      const open = () => {
        if (opened) return;
        opened = true;
        controller.enqueue(
          frameEvent({
            event_type: "interaction.created",
            interaction: {
              id: generationId,
              status: "in_progress",
              object: "interaction",
              model: servedModel ?? request.model,
              ...(request.service_tier ? { service_tier: request.service_tier } : {}),
              ...(request.response_modalities
                ? { response_modalities: [...request.response_modalities] }
                : {}),
            },
          }),
        );
      };
      try {
        for await (const part of result.stream) {
          assembler.handle(part, settlement);
          if (buffered.length) open();
          flush();
        }
        open();
        assembler.closeOpen();
        const usage = interactionsUsage(await result.usage, assembler.providerMetadata);
        finalInteraction = buildInteraction(assembler, {
          request,
          generationId,
          startedAt,
          usage,
          servedModel,
          rawFacts,
        });
        flush();
        controller.enqueue(
          frameEvent({
            event_type: "interaction.completed",
            interaction: {
              id: generationId,
              status: finalInteraction.status,
              object: "interaction",
              model: finalInteraction.model,
              usage,
              ...(finalInteraction.service_tier
                ? { service_tier: finalInteraction.service_tier }
                : {}),
              ...(finalInteraction.response_modalities
                ? { response_modalities: finalInteraction.response_modalities }
                : {}),
            },
          }),
        );
        controller.enqueue("event: done\ndata: [DONE]\n\n");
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
  return { stream, finalPayload: () => finalInteraction };
}

const interactionsSpec: ProtocolSpec<Interactions_Response_Type> = {
  protocol: "google-interactions",
  errorResponse: googleErrorResponse,
  captureResponse: (capture, body) => capture?.outputPayload(body),
  rewriteId: (body, generationId) => {
    body.id = generationId;
  },
  frame: (payload) => payload,
  streamErrorFrame: googleStreamErrorFrame,
  captureFinal: (capture, stream) => {
    const payload = stream.finalPayload?.();
    if (payload !== undefined) capture?.outputPayload(payload);
  },
};

/**
 * Route one Interactions request over the Gateway pipeline. The surface is stateless:
 * `previous_interaction_id`, `background: true`, `store: true`, agents and environments
 * are refused through the shared pipeline refusal (explicit 400), never silently dropped.
 */
export async function createInteractionsCompletion(
  request: Interactions_RequestBody_Type,
  context: PipelineCompletionContext,
) {
  let refusal: string | undefined;
  if (request.previous_interaction_id) {
    refusal = "previous_interaction_id is not supported by this Gateway.";
  } else if (request.background === true) {
    refusal = "background: true is not supported by this Gateway.";
  } else if (request.store === true) {
    refusal = "store: true is not supported by this Gateway; Interactions requests are stateless.";
  } else if (request.agent !== undefined) {
    refusal = "agent interactions are not supported by this Gateway.";
  } else if (request.environment !== undefined) {
    refusal = "environment interactions are not supported by this Gateway.";
  }
  const session = extractRoutingSessionFromTexts(
    interactionsSessionTexts(request),
    context.headers,
    context.chat?.chatId,
    { workspace: context.workspaceId, secret: context.deps.config.authSecret },
    { session_id: request.session_id },
  );
  return runCompletion({
    context,
    spec: interactionsSpec,
    model: request.model,
    stream: request.stream ?? false,
    serviceTier: request.service_tier === "standard" ? "default" : request.service_tier,
    refusal,
    ...routingOptions(request),
    session,
    clientSession: explicitClientSessionId(context.headers, { session_id: request.session_id }),
    attemptNonStreaming: async (provider, settle, generationId, model) => ({
      ok: true,
      value: await InteractionsNonStreamingCompletion(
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
      value: await InteractionsStreamCompletion(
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
