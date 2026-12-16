import {
  jsonSchema,
  tool,
  type LanguageModelUsage,
  type ModelMessage,
  type TextStreamPart,
  type ToolSet,
} from "ai";
import { openai } from "@ai-sdk/openai";
import type { JSONValue } from "@ai-sdk/provider";

import type { RoutedProvider } from "../connector";
import { parseToolInput } from "../openai/translator";
import { mediaTypeForUrl, mediaUrl } from "../media";
import { routerReasoning, routerReplay } from "../reasoning";
import { routingOptions } from "../routing/extensions";
import {
  CompletionRequestError,
  CompletionStreamError,
  GenerationSettlement,
  createAISDKStream,
  openAIProtocolErrorResponse,
  runCompletion,
  throwStreamError,
  type CanonicalRequest,
  type PipelineCompletionContext,
  type ProtocolSpec,
  type TranslatorStream,
  type genCallbackType,
  type RawFacts,
} from "../pipeline";
import { boundedMessage, type UpstreamFailure } from "../routing/failures";
import { extractRoutingSessionFromTexts, explicitClientSessionId } from "../routing/session";
import type {
  ResponsesInputItem_Type,
  ResponsesMessageContent_Type,
  ResponsesOutputItem_Type,
  Responses_RequestBody_Type,
  Responses_Response_Type,
  Responses_StreamEvent_Type,
  ResponsesUsage_Type,
  ResponsesCacheControl_Type,
} from "./types";

/** Response id for a pipeline generation id (`gen-<uuid>` → `resp_<uuid>`). */
function responseIdFor(generationId: string): string {
  return `resp_${generationId.replace(/^gen-/, "")}`;
}

function frameEvent(event: Responses_StreamEvent_Type): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

/** Framed Responses `error` event for a failure after output started (never retried). */
export function responsesStreamErrorFrame(failure: UpstreamFailure, _providerSlug: string): string {
  const event: Responses_StreamEvent_Type = {
    type: "error",
    code: typeof failure.code === "string" ? failure.code : null,
    message: boundedMessage(failure.message),
    param: null,
  };
  return frameEvent(event);
}

/** Inline base64 image data URL: the one inline media form preserved (files are URL-only). */
function inlineImageData(value: string): { data: string; mediaType: string } | undefined {
  if (!value.startsWith("data:")) return undefined;
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(value);
  if (!match?.[1]?.startsWith("image/")) {
    throw new CompletionRequestError("Inline image data must be a base64 image data URL.");
  }
  return { data: match[2]!, mediaType: match[1]! };
}

type ToolContentValue =
  | { type: "text"; text: string }
  | {
      type: "file";
      data: { type: "data"; data: string } | { type: "url"; url: URL };
      mediaType: string;
      filename?: string;
    };

/**
 * Convert a tool output (plain text, or ordered text/image/file parts) to a tool-result output.
 * Files inside outputs are URL-only, like user files; inline images stay inline.
 */
function toolOutputValue(output: ResponsesMessageContent_Type) {
  if (typeof output === "string") return { type: "text", value: output };
  const values: ToolContentValue[] = [];
  let text = "";
  for (const part of output) {
    if (part.type === "input_text" || part.type === "output_text") {
      text += part.text;
      values.push({ type: "text", text: part.text });
    } else if (part.type === "refusal") {
      text += part.refusal;
      values.push({ type: "text", text: part.refusal });
    } else if (part.type === "input_image") {
      if (part.file_id) {
        throw new CompletionRequestError("input_image file_id is not supported.");
      }
      if (!part.image_url) {
        throw new CompletionRequestError("input_image requires image_url.");
      }
      const inline = inlineImageData(part.image_url);
      if (inline) {
        values.push({
          type: "file",
          data: { type: "data", data: inline.data },
          mediaType: inline.mediaType,
        });
      } else {
        const url = mediaUrl(part.image_url);
        values.push({
          type: "file",
          data: { type: "url", url },
          mediaType: mediaTypeForUrl(url, "image/*"),
        });
      }
    } else if (part.type === "input_file") {
      if (part.file_data || part.file_id) {
        throw new CompletionRequestError(
          "input_file requires file_url; inline file_data and file_id are not supported.",
        );
      }
      if (!part.file_url) {
        throw new CompletionRequestError("input_file requires file_url.");
      }
      const url = mediaUrl(part.file_url);
      values.push({
        type: "file",
        data: { type: "url", url },
        mediaType: mediaTypeForUrl(url),
        filename: part.filename,
      });
    } else {
      throw new CompletionRequestError(`Unsupported tool output part type ${part.type}.`);
    }
  }
  return values.every((value) => value.type === "text")
    ? { type: "text", value: text }
    : { type: "content", value: values };
}

/** Every ephemeral cache directive in a request (message parts first, then tools). */
function responsesCacheControls(request: Responses_RequestBody_Type) {
  const found: { type: "ephemeral"; ttl?: "5m" | "1h" }[] = [];
  if (request.cache_control) found.push(request.cache_control);
  if (typeof request.input !== "string") {
    for (const item of request.input) {
      if (!("role" in item) || typeof item.content === "string") continue;
      for (const part of item.content) {
        if ("cache_control" in part && part.cache_control) found.push(part.cache_control);
      }
    }
  }
  for (const definition of request.tools ?? []) {
    if (definition.cache_control) found.push(definition.cache_control);
  }
  return found;
}

/** Cache-control TTLs declared by a Responses request, for settlement cost facts. */
export function responsesCacheTtls(request: Responses_RequestBody_Type): Set<string> {
  return new Set(responsesCacheControls(request).map((control) => control.ttl ?? "5m"));
}

/** Per-part cache breakpoint options for Anthropic/OpenRouter connectors (the Chat pattern). */
function cachePartOptions(control: ResponsesCacheControl_Type | undefined) {
  return control
    ? {
        providerOptions: {
          anthropic: { cacheControl: control },
          openrouter: { cacheControl: control },
        },
      }
    : {};
}

type UserPart = Extract<Extract<ModelMessage, { role: "user" }>["content"], unknown[]>[number];
type AssistantPart = Extract<
  Extract<ModelMessage, { role: "assistant" }>["content"],
  unknown[]
>[number];

function inputTextParts(content: ResponsesMessageContent_Type): string | undefined {
  if (typeof content === "string") return content;
  const texts: string[] = [];
  for (const part of content) {
    if (part.type === "input_text" || part.type === "output_text") texts.push(part.text);
    else if (part.type === "refusal") texts.push(part.refusal);
  }
  return texts.join("") || undefined;
}

/** First instruction/user/assistant texts of a Responses request, for the session hash fallback. */
export function responsesSessionTexts(request: Responses_RequestBody_Type) {
  let user: string | undefined;
  let assistant: string | undefined;
  if (typeof request.input === "string") {
    user = request.input || undefined;
  } else {
    for (const item of request.input) {
      if ("role" in item && (item.role === "user" || item.role === "assistant")) {
        const text = inputTextParts(item.content);
        if (!text) continue;
        if (item.role === "user" && user === undefined) user = text;
        else if (item.role === "assistant" && assistant === undefined) assistant = text;
      }
    }
  }
  return { system: request.instructions, user, assistant };
}

function userMessageParts(content: ResponsesMessageContent_Type): UserPart[] {
  if (typeof content === "string") return [];
  const parts: UserPart[] = [];
  for (const part of content) {
    if (part.type === "input_text" || part.type === "output_text") {
      parts.push({ type: "text", text: part.text, ...cachePartOptions(part.cache_control) });
    } else if (part.type === "input_image") {
      if (part.detail && part.detail !== "auto") {
        throw new CompletionRequestError(
          `input_image detail "${part.detail}" is not supported; omit detail or send "auto".`,
        );
      }
      if (part.file_id) {
        throw new CompletionRequestError("input_image file_id is not supported.");
      }
      if (!part.image_url) {
        throw new CompletionRequestError("input_image requires image_url.");
      }
      const inline = inlineImageData(part.image_url);
      parts.push(
        inline
          ? ({
              type: "image",
              image: inline.data,
              mediaType: inline.mediaType,
              ...cachePartOptions(part.cache_control),
            } as UserPart)
          : ({
              type: "image",
              image: mediaUrl(part.image_url),
              ...cachePartOptions(part.cache_control),
            } as UserPart),
      );
    } else if (part.type === "input_file") {
      if (part.file_data || part.file_id) {
        throw new CompletionRequestError(
          "input_file requires file_url; inline file_data and file_id are not supported.",
        );
      }
      if (!part.file_url) {
        throw new CompletionRequestError("input_file requires file_url.");
      }
      const url = mediaUrl(part.file_url);
      parts.push({
        type: "file",
        data: url,
        mediaType: mediaTypeForUrl(url),
        filename: part.filename,
        ...cachePartOptions(part.cache_control),
      } as UserPart);
    } else {
      throw new CompletionRequestError(`Unsupported user content part type ${part.type}.`);
    }
  }
  return parts;
}

/** Convert a Responses request body into canonical model messages. */
export function responsesToModelMessages(request: Responses_RequestBody_Type): ModelMessage[] {
  const toolNamesByCallId = new Map<string, string>();
  const messages: ModelMessage[] = [];
  if (request.instructions) messages.push({ role: "system", content: request.instructions });

  const items: ResponsesInputItem_Type[] =
    typeof request.input === "string"
      ? [{ type: "message", role: "user", content: request.input }]
      : request.input;

  let pendingAssistant: AssistantPart[] = [];
  const flushAssistant = () => {
    if (pendingAssistant.length > 0) {
      messages.push({ role: "assistant", content: [...pendingAssistant] } as ModelMessage);
      pendingAssistant = [];
    }
  };
  const pushMessage = (message: ModelMessage) => {
    flushAssistant();
    messages.push(message);
  };

  for (const item of items) {
    if ("role" in item) {
      if (item.role === "system" || item.role === "developer") {
        if (typeof item.content === "string")
          pushMessage({ role: "system", content: item.content });
        else
          for (const part of item.content) {
            if (!("text" in part))
              throw new CompletionRequestError("Instructions must contain text.");
            pushMessage({
              role: "system",
              content: part.text,
              ...cachePartOptions(part.cache_control),
            });
          }
      } else if (item.role === "user") {
        if (typeof item.content === "string") {
          pushMessage({ role: "user", content: item.content });
        } else {
          const parts = userMessageParts(item.content);
          pushMessage({ role: "user", content: parts.length > 0 ? parts : "" });
        }
      } else {
        if (typeof item.content === "string")
          pendingAssistant.push({ type: "text", text: item.content });
        else
          for (const part of item.content) {
            if ("text" in part)
              pendingAssistant.push({
                type: "text",
                text: part.text,
                ...cachePartOptions(part.cache_control),
              });
            else if (part.type === "refusal")
              pendingAssistant.push({ type: "text", text: part.refusal });
            else throw new CompletionRequestError("Unsupported assistant message content.");
          }
      }
      continue;
    }
    if (item.type === "reasoning") {
      const text =
        (item.content ?? []).map((part) => part.text).join("") ||
        (item.summary ?? []).map((part) => part.text).join("");
      const encrypted = item.encrypted_content ?? undefined;
      const signature = item.signature;
      const redacted = item.redacted_data;
      const replay = routerReplay({
        signature,
        encrypted,
        redacted,
        id: item.id,
        text: text || undefined,
      });
      const openaiOptions = {
        ...(item.id ? { itemId: item.id } : {}),
        ...(encrypted ? { reasoningEncryptedContent: encrypted } : {}),
      };
      const anthropicOptions = {
        ...(signature ? { signature } : {}),
        ...(redacted ? { redactedData: redacted } : {}),
      };
      const hasOptions =
        Object.keys(openaiOptions).length > 0 ||
        Object.keys(anthropicOptions).length > 0 ||
        replay.reasoning_details.length > 0;
      pendingAssistant.push({
        type: "reasoning",
        text,
        ...(hasOptions
          ? {
              providerOptions: {
                ...(Object.keys(openaiOptions).length > 0 ? { openai: openaiOptions } : {}),
                ...(Object.keys(anthropicOptions).length > 0
                  ? { anthropic: anthropicOptions }
                  : {}),
                ...(replay.reasoning_details.length > 0 ? { openrouter: replay } : {}),
              },
            }
          : {}),
      } as AssistantPart);
      continue;
    }
    if (item.type === "function_call") {
      toolNamesByCallId.set(item.call_id, item.name);
      pendingAssistant.push({
        type: "tool-call",
        toolCallId: item.call_id,
        toolName: item.name,
        input: parseToolInput(item.arguments),
      } as AssistantPart);
      continue;
    }
    if (item.type === "function_call_output") {
      pushMessage({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: item.call_id,
            toolName: toolNamesByCallId.get(item.call_id) ?? item.call_id,
            output: toolOutputValue(item.output),
          },
        ],
      } as ModelMessage);
      continue;
    }
    if (item.type === "custom_tool_call") {
      toolNamesByCallId.set(item.call_id, item.name);
      pendingAssistant.push({
        type: "tool-call",
        toolCallId: item.call_id,
        toolName: item.name,
        input: item.input,
      } as AssistantPart);
      continue;
    }
    if (item.type === "custom_tool_call_output") {
      pushMessage({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: item.call_id,
            toolName: toolNamesByCallId.get(item.call_id) ?? item.call_id,
            output: toolOutputValue(item.output),
          },
        ],
      } as ModelMessage);
      continue;
    }
    if (item.type === "compaction") {
      pendingAssistant.push({
        type: "custom",
        kind: "openai.compaction",
        providerOptions: {
          openai: {
            type: "compaction",
            itemId: item.id,
            ...(item.encrypted_content ? { encryptedContent: item.encrypted_content } : {}),
          },
        },
      } as AssistantPart);
      continue;
    }
    if (item.type === "compaction_trigger") {
      // Position-independent in the SDK: the canonical builder forwards it as an option.
      continue;
    }
    throw new CompletionRequestError("item_reference input is not supported.");
  }
  flushAssistant();
  return messages;
}

function allowedToolNames(
  choice: Responses_RequestBody_Type["tool_choice"],
): Set<string> | undefined {
  if (choice && typeof choice === "object" && choice.type === "allowed_tools") {
    return new Set(choice.tools.map((tool) => tool.name));
  }
  return undefined;
}

/** Convert a Responses request for one routed attempt into the canonical pipeline request. */
export function responsesFormat(
  format: NonNullable<Responses_RequestBody_Type["text"]>["format"],
): CanonicalRequest["responseFormat"] {
  if (format?.type === "json_schema") {
    return {
      type: "json_schema",
      json_schema: {
        name: format.name,
        description: format.description,
        schema: format.schema as Record<string, unknown> | undefined,
        strict: format.strict,
      },
    };
  }
  if (format?.type === "json_object") return { type: "json_object" };
  return undefined;
}

/** The one `include` control this surface honors itself (encrypted reasoning in output). */
const SUPPORTED_INCLUDE: Record<string, boolean> = { "reasoning.encrypted_content": true };

/** Convert a Responses request for one routed attempt into the canonical pipeline request. */
export function responsesToCanonical(
  request: Responses_RequestBody_Type,
  provider: RoutedProvider,
): CanonicalRequest {
  for (const value of request.include ?? []) {
    if (SUPPORTED_INCLUDE[value] !== true) {
      throw new CompletionRequestError(`Unsupported include value ${value}.`);
    }
  }
  const responsesProvider =
    provider.info.npm === "@ai-sdk/openai" ||
    provider.info.npm === "@opencoredev/loginwithchatgpt-ai";
  const hasCompaction =
    Array.isArray(request.input) && request.input.some((item) => item.type === "compaction");
  if (hasCompaction && !responsesProvider) {
    throw new CompletionRequestError(
      "Compaction replay requires an OpenAI Responses provider.",
      true,
    );
  }
  const compactionTriggered =
    request.compaction_trigger === true ||
    (Array.isArray(request.input) &&
      request.input.some((item) => item.type === "compaction_trigger"));
  const openaiOptions: Record<string, JSONValue> = {};
  if (request.safety_identifier) openaiOptions.safetyIdentifier = request.safety_identifier;
  if (request.truncation) openaiOptions.truncation = request.truncation;
  if (request.context_management?.length) {
    openaiOptions.contextManagement = request.context_management.map((entry) => ({
      type: "compaction",
      compactThreshold: entry.compact_threshold,
    }));
  }
  if (compactionTriggered) openaiOptions.compactionTrigger = true;
  if (responsesProvider && request.include?.length) {
    openaiOptions.include = [...request.include];
  }
  if (request.prompt_cache_options) {
    openaiOptions.promptCacheOptions = { ...request.prompt_cache_options };
  }
  if (request.prompt_cache_retention) {
    openaiOptions.promptCacheRetention = request.prompt_cache_retention;
  }
  if (request.reasoning?.context) openaiOptions.reasoningContext = request.reasoning.context;
  if (request.reasoning?.mode) openaiOptions.reasoningMode = request.reasoning.mode;
  const choice = request.tool_choice;
  let toolChoice: CanonicalRequest["toolChoice"];
  if (choice === undefined) toolChoice = undefined;
  else if (typeof choice === "string") toolChoice = choice;
  else if (choice.type === "allowed_tools") toolChoice = choice.mode;
  else toolChoice = { type: "tool", toolName: choice.name };
  const format = request.text?.format;
  return {
    messages: responsesToModelMessages(request),
    buildTools: () => {
      const tools: ToolSet = {};
      const allowed = allowedToolNames(choice);
      for (const definition of request.tools ?? []) {
        if (allowed && !allowed.has(definition.name)) continue;
        if (definition.type === "function") {
          tools[definition.name] = tool({
            description: definition.description,
            inputSchema: jsonSchema(definition.parameters ?? { type: "object", properties: {} }),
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
        } else {
          if (
            provider.info.npm !== "@ai-sdk/openai" &&
            provider.info.npm !== "@opencoredev/loginwithchatgpt-ai"
          ) {
            throw new CompletionRequestError(
              "Custom tools require an OpenAI Responses provider.",
              true,
            );
          }
          tools[definition.name] = openai.tools.customTool({
            description: definition.description,
            format: definition.format as never,
          });
        }
      }
      if (allowed && [...allowed].some((name) => !(name in tools))) {
        throw new CompletionRequestError("allowed_tools must refer to declared tools.");
      }
      return tools;
    },
    toolChoice,
    maxOutputTokens: request.max_output_tokens,
    temperature: request.temperature,
    topP: request.top_p,
    topK: request.top_k,
    reasoning:
      request.reasoning?.effort ||
      request.reasoning?.enabled != null ||
      request.reasoning?.max_tokens != null ||
      request.reasoning?.exclude != null
        ? {
            effort: request.reasoning?.effort,
            enabled: request.reasoning?.enabled,
            max_tokens: request.reasoning?.max_tokens,
            exclude: request.reasoning?.exclude,
          }
        : undefined,
    reasoningEffort: request.reasoning?.effort,
    reasoningSummary: request.reasoning?.summary,
    textVerbosity: request.text?.verbosity,
    minP: request.min_p,
    topA: request.top_a,
    repetitionPenalty: request.repetition_penalty,
    cacheControl: request.cache_control,
    explicitCaching: responsesCacheControls(request).length > 0,
    ...(Object.keys(openaiOptions).length > 0 ? { openaiOptions } : {}),
    serviceTier: request.service_tier,
    parallelToolCalls: request.parallel_tool_calls,
    promptCacheKey: request.prompt_cache_key,
    user: request.user,
    responseFormat: responsesFormat(format),
    present: {
      stop: false,
      topK: request.top_k != null,
      seed: false,
      presencePenalty: false,
      frequencyPenalty: false,
    },
  };
}

type BlockState =
  | { kind: "text"; id: string; text: string }
  | {
      kind: "reasoning";
      id: string;
      summaries: string[];
      encrypted?: string;
      signature?: string;
      redacted?: string;
    }
  | { kind: "function"; id: string; callId: string; name: string; argsText: string }
  | { kind: "custom"; id: string; callId: string; name: string; inputText: string }
  | { kind: "compaction"; id: string; encrypted?: string };

function providerField(
  part: TextStreamPart<ToolSet>,
  provider: string,
  field: string,
): string | undefined {
  const metadata = "providerMetadata" in part ? part.providerMetadata : undefined;
  const value = metadata?.[provider]?.[field];
  return typeof value === "string" ? value : undefined;
}

/** Accumulates SDK stream parts into Responses output items, emitting typed events when streaming. */
class ResponsesAssembler {
  readonly blocks: BlockState[] = [];
  private readonly open = new Map<string, number>();
  private readonly finalStatus = new Map<number, string>();
  private readonly reasoningOpen = new Map<string, { index: number; nextSummary: number }>();
  private readonly summaryIndexByPart = new Map<string, number>();
  private endedText: number | undefined;
  finishReason: string | undefined;

  constructor(
    private readonly base: string,
    private readonly customNames: ReadonlySet<string>,
    private readonly emit?: (event: Responses_StreamEvent_Type) => void,
    private readonly includeEncrypted = false,
    private readonly excludeReasoning = false,
  ) {}

  private itemId(kind: string, index: number): string {
    const prefixes: Record<string, string> = { text: "msg", reasoning: "rs", compaction: "cmp" };
    const prefix = prefixes[kind] ?? "fc";
    return `${prefix}_${this.base}_${index}`;
  }

  private item(block: BlockState, index: number, status: string): ResponsesOutputItem_Type {
    if (block.kind === "text") {
      return {
        id: block.id,
        type: "message",
        status,
        role: "assistant",
        content:
          status !== "in_progress"
            ? [{ type: "output_text", text: block.text, annotations: [] }]
            : [],
      };
    }
    if (block.kind === "reasoning") {
      return {
        id: block.id,
        type: "reasoning",
        status,
        summary: Array.from({ length: block.summaries.length }, (_, summaryIndex) => ({
          type: "summary_text" as const,
          text: block.summaries[summaryIndex] ?? "",
        })),
        ...(block.encrypted && this.includeEncrypted ? { encrypted_content: block.encrypted } : {}),
        ...(block.signature ? { signature: block.signature } : {}),
        ...(block.redacted ? { redacted_data: block.redacted } : {}),
      };
    }
    if (block.kind === "function") {
      return {
        id: block.id,
        type: "function_call",
        status,
        call_id: block.callId,
        name: block.name,
        arguments: block.argsText,
      };
    }
    if (block.kind === "compaction") {
      return {
        id: block.id,
        type: "compaction",
        status,
        encrypted_content: block.encrypted,
      };
    }
    return {
      id: block.id,
      type: "custom_tool_call",
      status,
      call_id: block.callId,
      name: block.name,
      input: block.inputText,
    };
  }

  output(status = "completed"): ResponsesOutputItem_Type[] {
    return this.blocks.map((block, index) =>
      this.item(block, index, this.finalStatus.get(index) ?? status),
    );
  }

  /** Mark still-open blocks incomplete without emitting events (late-failure path). */
  failOpen() {
    for (const index of this.open.values()) this.finalStatus.set(index, "incomplete");
    if (this.endedText !== undefined) this.finalStatus.set(this.endedText, "incomplete");
    for (const info of this.reasoningOpen.values()) {
      this.finalStatus.set(info.index, "incomplete");
    }
  }

  private openBlock(key: string, block: BlockState, index: number) {
    this.blocks.push(block);
    this.open.set(key, index);
    this.emit?.({
      type: "response.output_item.added",
      output_index: index,
      item: this.item(block, index, "in_progress"),
    });
  }

  private closeBlock(index: number, itemStatus = "completed") {
    const block = this.blocks[index];
    if (!block || this.finalStatus.has(index)) return;
    this.finalStatus.set(index, itemStatus);
    if (block.kind === "text") {
      this.emit?.({
        type: "response.output_text.done",
        item_id: block.id,
        output_index: index,
        content_index: 0,
        text: block.text,
      });
      this.emit?.({
        type: "response.content_part.done",
        item_id: block.id,
        output_index: index,
        content_index: 0,
        part: { type: "output_text", text: block.text, annotations: [] },
      });
    }
    if (block.kind === "reasoning") {
      block.summaries.forEach((text, summaryIndex) => {
        this.emit?.({
          type: "response.reasoning_summary_text.done",
          item_id: block.id,
          output_index: index,
          summary_index: summaryIndex,
          text,
        });
        this.emit?.({
          type: "response.reasoning_summary_part.done",
          item_id: block.id,
          output_index: index,
          summary_index: summaryIndex,
          part: { type: "summary_text", text },
        });
      });
    }
    this.emit?.({
      type: "response.output_item.done",
      output_index: index,
      item: this.item(block, index, itemStatus),
    });
  }

  /** Close merged reasoning items before a different block type begins. */
  private closeReasoningBlocks() {
    for (const info of this.reasoningOpen.values()) {
      this.closeBlock(info.index);
    }
    this.reasoningOpen.clear();
  }

  /** Close every block still open (streaming only emits their done events). */
  closeOpen(itemStatus = "completed") {
    const indexes = new Set([
      ...this.open.values(),
      ...Array.from(this.reasoningOpen.values(), (info) => info.index),
      ...(this.endedText === undefined ? [] : [this.endedText]),
    ]);
    for (const index of [...indexes].sort((a, b) => a - b)) {
      this.closeBlock(index, itemStatus);
    }
    this.open.clear();
    this.reasoningOpen.clear();
    this.endedText = undefined;
  }

  handle(part: TextStreamPart<ToolSet>, settlement: GenerationSettlement) {
    // Providers send text-end before revealing a length/content-filter finish. Delay
    // only the final item close until the next block or terminal reason is known.
    if (
      this.endedText !== undefined &&
      (part.type === "text-start" ||
        part.type === "reasoning-start" ||
        part.type === "tool-input-start" ||
        part.type === "tool-call" ||
        part.type === "custom")
    ) {
      this.closeBlock(this.endedText);
      this.endedText = undefined;
    }
    switch (part.type) {
      case "text-start":
      case "text-delta":
      case "text-end":
        this.closeReasoningBlocks();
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
        this.closeReasoningBlocks();
        this.handleToolParts(part, settlement);
        break;
      case "custom":
        this.closeReasoningBlocks();
        this.handleCustomPart(part, settlement);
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
        const index = this.blocks.length;
        this.openBlock(part.id, { kind: "text", id: this.itemId("text", index), text: "" }, index);
        this.emit?.({
          type: "response.content_part.added",
          item_id: this.itemId("text", index),
          output_index: index,
          content_index: 0,
          part: { type: "output_text", text: "", annotations: [] },
        });
        break;
      }
      case "text-delta": {
        const index = this.open.get(part.id);
        const block = index === undefined ? undefined : this.blocks[index];
        if (block?.kind !== "text") break;
        if (part.text) settlement.markOutput();
        block.text += part.text;
        if (part.text) {
          this.emit?.({
            type: "response.output_text.delta",
            item_id: block.id,
            output_index: index!,
            content_index: 0,
            delta: part.text,
          });
        }
        break;
      }
      case "text-end": {
        const index = this.open.get(part.id);
        if (index !== undefined) {
          this.endedText = index;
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
    if (this.excludeReasoning) return;
    switch (part.type) {
      case "reasoning-start": {
        const routed = routerReasoning(part.providerMetadata);
        const providerId = routed.id ?? providerField(part, "openai", "itemId");
        const existing = providerId ? this.reasoningOpen.get(providerId) : undefined;
        if (existing) {
          this.summaryIndexByPart.set(part.id, existing.nextSummary++);
          this.open.set(part.id, existing.index);
          const block = this.blocks[existing.index];
          if (block?.kind === "reasoning") {
            block.signature ??= providerField(part, "anthropic", "signature") ?? routed.signature;
            block.redacted ??= providerField(part, "anthropic", "redactedData") ?? routed.redacted;
          }
          break;
        }
        const index = this.blocks.length;
        const block: BlockState = {
          kind: "reasoning",
          id: providerId ?? this.itemId("reasoning", index),
          summaries: [],
          signature: providerField(part, "anthropic", "signature") ?? routed.signature,
          redacted: providerField(part, "anthropic", "redactedData") ?? routed.redacted,
        };
        this.openBlock(part.id, block, index);
        this.summaryIndexByPart.set(part.id, 0);
        if (providerId) {
          this.reasoningOpen.set(providerId, { index, nextSummary: 1 });
        }
        break;
      }
      case "reasoning-delta": {
        const index = this.open.get(part.id);
        const block = index === undefined ? undefined : this.blocks[index];
        if (block?.kind !== "reasoning") break;
        const signature =
          providerField(part, "anthropic", "signature") ??
          routerReasoning(part.providerMetadata).signature;
        if (signature) block.signature = signature;
        if (!part.text || part.text === "[REDACTED]") break;
        settlement.markOutput();
        const summaryIndex = this.summaryIndexByPart.get(part.id) ?? 0;
        if (block.summaries[summaryIndex] === undefined) {
          block.summaries[summaryIndex] = "";
          this.emit?.({
            type: "response.reasoning_summary_part.added",
            item_id: block.id,
            output_index: index!,
            summary_index: summaryIndex,
            part: { type: "summary_text", text: "" },
          });
        }
        block.summaries[summaryIndex] += part.text;
        this.emit?.({
          type: "response.reasoning_summary_text.delta",
          item_id: block.id,
          output_index: index!,
          summary_index: summaryIndex,
          delta: part.text,
        });
        break;
      }
      case "reasoning-end": {
        const index = this.open.get(part.id);
        const block = index === undefined ? undefined : this.blocks[index];
        if (index === undefined || block?.kind !== "reasoning") break;
        const routed = routerReasoning(part.providerMetadata);
        block.signature =
          providerField(part, "anthropic", "signature") ?? routed.signature ?? block.signature;
        block.redacted =
          providerField(part, "anthropic", "redactedData") ?? routed.redacted ?? block.redacted;
        block.encrypted =
          providerField(part, "openai", "reasoningEncryptedContent") ??
          routed.encrypted ??
          block.encrypted;
        this.open.delete(part.id);
        this.summaryIndexByPart.delete(part.id);
        if (!this.reasoningOpen.has(block.id)) this.closeBlock(index);
        break;
      }
    }
  }

  private handleCustomPart(
    part: Extract<TextStreamPart<ToolSet>, { type: "custom" }>,
    settlement: GenerationSettlement,
  ) {
    if (part.kind !== "openai.compaction") return;
    settlement.markOutput();
    const metadata = part.providerMetadata?.openai;
    const itemId = typeof metadata?.itemId === "string" ? metadata.itemId : undefined;
    const encrypted =
      typeof metadata?.encryptedContent === "string" ? metadata.encryptedContent : undefined;
    const index = this.blocks.length;
    const block: BlockState = {
      kind: "compaction",
      id: itemId ?? this.itemId("compaction", index),
      encrypted,
    };
    this.blocks.push(block);
    this.emit?.({
      type: "response.output_item.added",
      output_index: index,
      item: this.item(block, index, "in_progress"),
    });
    this.emit?.({
      type: "response.output_item.done",
      output_index: index,
      item: this.item(block, index, "completed"),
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
      case "tool-input-start": {
        const index = this.blocks.length;
        const custom = this.customNames.has(part.toolName);
        this.openBlock(
          part.id,
          custom
            ? {
                kind: "custom",
                id: this.itemId("custom", index),
                callId: part.id,
                name: part.toolName,
                inputText: "",
              }
            : {
                kind: "function",
                id: this.itemId("function", index),
                callId: part.id,
                name: part.toolName,
                argsText: "",
              },
          index,
        );
        break;
      }
      case "tool-input-delta": {
        const index = this.open.get(part.id);
        const block = index === undefined ? undefined : this.blocks[index];
        if (!block || (block.kind !== "function" && block.kind !== "custom")) break;
        if (part.delta) settlement.markOutput();
        if (block.kind === "function") {
          block.argsText += part.delta;
          if (part.delta) {
            this.emit?.({
              type: "response.function_call_arguments.delta",
              item_id: block.id,
              output_index: index!,
              delta: part.delta,
            });
          }
        } else {
          block.inputText += part.delta;
          if (part.delta) {
            this.emit?.({
              type: "response.custom_tool_call_input.delta",
              item_id: block.id,
              output_index: index!,
              delta: part.delta,
            });
          }
        }
        break;
      }
      case "tool-call":
        this.handleToolCall(part, settlement);
        break;
    }
  }

  private handleToolCall(
    part: Extract<TextStreamPart<ToolSet>, { type: "tool-call" }>,
    settlement: GenerationSettlement,
  ) {
    settlement.markOutput();
    const index = this.open.get(part.toolCallId);
    const text = typeof part.input === "string" ? part.input : JSON.stringify(part.input ?? {});
    if (index !== undefined) {
      const block = this.blocks[index];
      if (block?.kind === "function" && !block.argsText) {
        block.argsText = text;
        this.emit?.({
          type: "response.function_call_arguments.delta",
          item_id: block.id,
          output_index: index,
          delta: text,
        });
      }
      if (block?.kind === "custom" && !block.inputText) {
        block.inputText = text;
        this.emit?.({
          type: "response.custom_tool_call_input.delta",
          item_id: block.id,
          output_index: index,
          delta: text,
        });
      }
      if (block?.kind === "function") {
        this.emit?.({
          type: "response.function_call_arguments.done",
          item_id: block.id,
          output_index: index,
          name: block.name,
          arguments: block.argsText,
        });
      }
      if (block?.kind === "custom") {
        this.emit?.({
          type: "response.custom_tool_call_input.done",
          item_id: block.id,
          output_index: index,
          name: block.name,
          input: block.inputText,
        });
      }
      this.closeBlock(index);
      this.open.delete(part.toolCallId);
    } else {
      const at = this.blocks.length;
      const custom = this.customNames.has(part.toolName);
      const block: BlockState = custom
        ? {
            kind: "custom",
            id: this.itemId("custom", at),
            callId: part.toolCallId,
            name: part.toolName,
            inputText: text,
          }
        : {
            kind: "function",
            id: this.itemId("function", at),
            callId: part.toolCallId,
            name: part.toolName,
            argsText: text,
          };
      this.blocks.push(block);
      this.emit?.({
        type: "response.output_item.added",
        output_index: at,
        item: this.item(block, at, "in_progress"),
      });
      if (block.kind === "function") {
        this.emit?.({
          type: "response.function_call_arguments.delta",
          item_id: block.id,
          output_index: at,
          delta: text,
        });
        this.emit?.({
          type: "response.function_call_arguments.done",
          item_id: block.id,
          output_index: at,
          name: block.name,
          arguments: block.argsText,
        });
      } else {
        this.emit?.({
          type: "response.custom_tool_call_input.delta",
          item_id: block.id,
          output_index: at,
          delta: text,
        });
        this.emit?.({
          type: "response.custom_tool_call_input.done",
          item_id: block.id,
          output_index: at,
          name: block.name,
          input: block.inputText,
        });
      }
      this.emit?.({
        type: "response.output_item.done",
        output_index: at,
        item: this.item(block, at, "completed"),
      });
    }
  }
}

function responsesUsage(usage: LanguageModelUsage): ResponsesUsage_Type {
  const input = usage.inputTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  return {
    input_tokens: input,
    output_tokens: output,
    total_tokens: usage.totalTokens ?? input + output,
    input_tokens_details: { cached_tokens: usage.inputTokenDetails.cacheReadTokens },
    output_tokens_details: { reasoning_tokens: usage.outputTokenDetails.reasoningTokens },
  };
}

type ResponsesTerminal = {
  status: "completed" | "incomplete" | "failed";
  eventType: "response.completed" | "response.incomplete" | "response.failed";
  incompleteReason?: string;
};

/** Map an SDK finish reason to the Responses terminal status (partial items are preserved). */
function terminalFor(finishReason: string | undefined): ResponsesTerminal {
  if (finishReason === "length") {
    return {
      status: "incomplete",
      eventType: "response.incomplete",
      incompleteReason: "max_output_tokens",
    };
  }
  if (finishReason === "content-filter" || finishReason === "content_filter") {
    return {
      status: "incomplete",
      eventType: "response.incomplete",
      incompleteReason: "content_filter",
    };
  }
  if (finishReason === "error" || finishReason === "interrupted") {
    return { status: "failed", eventType: "response.failed" };
  }
  return { status: "completed", eventType: "response.completed" };
}

function buildResponse(
  assembler: ResponsesAssembler,
  args: {
    request: Responses_RequestBody_Type;
    generationId: string;
    createdAt: number;
    status: string;
    incompleteReason?: string;
    usage: ResponsesUsage_Type | null;
  },
): Responses_Response_Type {
  const request = args.request;
  return {
    id: responseIdFor(args.generationId),
    object: "response",
    created_at: args.createdAt,
    status: args.status,
    error:
      args.status === "failed"
        ? { code: "server_error", message: "Upstream generation failed." }
        : null,
    incomplete_details:
      args.status === "incomplete"
        ? { reason: args.incompleteReason ?? "max_output_tokens" }
        : null,
    model: request.model,
    output: args.status === "in_progress" ? [] : assembler.output(),
    parallel_tool_calls: request.parallel_tool_calls ?? true,
    tool_choice: (request.tool_choice ?? "auto") as Responses_Response_Type["tool_choice"],
    tools: request.tools ?? [],
    temperature: request.temperature ?? null,
    top_p: request.top_p ?? null,
    max_output_tokens: request.max_output_tokens ?? null,
    reasoning: request.reasoning
      ? {
          effort: request.reasoning.effort ?? null,
          summary: request.reasoning.summary ?? null,
          ...(request.reasoning.max_tokens != null
            ? { max_tokens: request.reasoning.max_tokens }
            : {}),
          ...(request.reasoning.enabled != null ? { enabled: request.reasoning.enabled } : {}),
          ...(request.reasoning.exclude != null ? { exclude: request.reasoning.exclude } : {}),
        }
      : undefined,
    text: request.text
      ? {
          format: request.text.format ?? { type: "text" },
          verbosity: request.text.verbosity ?? null,
        }
      : undefined,
    service_tier: request.service_tier ?? null,
    metadata: request.metadata ?? {},
    usage: args.usage,
  };
}

function runAttempts(
  request: Responses_RequestBody_Type,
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
    responsesToCanonical(request, provider),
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
    cacheTtls: responsesCacheTtls(request),
    providerDispatched: () => providerDispatched,
    onSettled: settle,
    startedAt,
  });
  const customNames = new Set(
    (request.tools ?? [])
      .filter((definition) => definition.type === "custom")
      .map((definition) => definition.name),
  );
  return { abort, startedAt, result, settlement, customNames };
}

/** Adapt a Responses request to a non-streaming response using the AI SDK. */
export async function ResponsesNonStreamingCompletion(
  request: Responses_RequestBody_Type,
  provider: RoutedProvider,
  settle: genCallbackType,
  generationId: string,
  requestSignal?: AbortSignal | null,
): Promise<Responses_Response_Type> {
  const { result, settlement, customNames, startedAt } = runAttempts(
    request,
    provider,
    settle,
    generationId,
    requestSignal,
  );
  const assembler = new ResponsesAssembler(
    generationId.replace(/^gen-/, ""),
    customNames,
    undefined,
    (request.include ?? []).includes("reasoning.encrypted_content"),
    request.reasoning?.exclude === true,
  );
  try {
    for await (const part of result.stream) assembler.handle(part, settlement);
  } catch (error) {
    settlement.markError(error);
    await settlement.settle();
    // Native response.failed arrives as a stream error after partial output: return the
    // failed response with that output instead of discarding it and failing over.
    if (settlement.hasOutput && !requestSignal?.aborted) {
      assembler.failOpen();
      return buildResponse(assembler, {
        request,
        generationId,
        createdAt: Math.floor(startedAt / 1000),
        status: "failed",
        usage: null,
      });
    }
    throwStreamError(error, settlement.hasOutput);
  }
  const terminal = terminalFor(assembler.finishReason);
  assembler.closeOpen(terminal.status === "completed" ? "completed" : "incomplete");
  const response = buildResponse(assembler, {
    request,
    generationId,
    createdAt: Math.floor(startedAt / 1000),
    status: terminal.status,
    incompleteReason: terminal.incompleteReason,
    usage: responsesUsage(await result.usage),
  });
  await settlement.settle();
  return response;
}

/** Adapt a Responses request to a streaming response (typed `response.*` events). */
export async function ResponsesStreamCompletion(
  request: Responses_RequestBody_Type,
  provider: RoutedProvider,
  settle: genCallbackType,
  generationId: string,
  requestSignal?: AbortSignal | null,
): Promise<TranslatorStream> {
  const { abort, result, settlement, customNames, startedAt } = runAttempts(
    request,
    provider,
    settle,
    generationId,
    requestSignal,
  );
  let finalResponse: Responses_Response_Type | undefined;
  let liveAssembler: ResponsesAssembler | undefined;
  const base = generationId.replace(/^gen-/, "");
  let sequence = 0;
  const withSequence = (event: Responses_StreamEvent_Type): Responses_StreamEvent_Type => ({
    ...event,
    sequence_number: sequence++,
  });
  const stream = new ReadableStream<string>({
    async start(controller) {
      let buffered: Responses_StreamEvent_Type[] = [];
      let opened = false;
      const assembler = new ResponsesAssembler(
        base,
        customNames,
        (event) => buffered.push(event),
        (request.include ?? []).includes("reasoning.encrypted_content"),
        request.reasoning?.exclude === true,
      );
      liveAssembler = assembler;
      const flush = () => {
        for (const event of buffered) controller.enqueue(frameEvent(withSequence(event)));
        buffered = [];
      };
      const inProgress = () =>
        buildResponse(assembler, {
          request,
          generationId,
          createdAt: Math.floor(startedAt / 1000),
          status: "in_progress",
          usage: null,
        });
      // The opening events wait for the first content part: `start` parts arrive before the
      // provider responds, and emitting earlier would commit the stream before failover.
      const open = () => {
        if (opened) return;
        opened = true;
        controller.enqueue(
          frameEvent(withSequence({ type: "response.created", response: inProgress() })),
        );
        controller.enqueue(
          frameEvent(withSequence({ type: "response.in_progress", response: inProgress() })),
        );
      };
      try {
        for await (const part of result.stream) {
          assembler.handle(part, settlement);
          if (buffered.length) open();
          flush();
        }
        open();
        const terminal = terminalFor(assembler.finishReason);
        assembler.closeOpen(terminal.status === "completed" ? "completed" : "incomplete");
        finalResponse = buildResponse(assembler, {
          request,
          generationId,
          createdAt: Math.floor(startedAt / 1000),
          status: terminal.status,
          incompleteReason: terminal.incompleteReason,
          usage: responsesUsage(await result.usage),
        });
        flush();
        controller.enqueue(
          frameEvent(
            withSequence({
              type: terminal.eventType,
              response: finalResponse,
            } as Responses_StreamEvent_Type),
          ),
        );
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
    finalPayload: () => finalResponse,
    // Late failure: a failed terminal carrying the partial output, then the error event.
    errorFrame: (failure) => {
      const assembler =
        liveAssembler ??
        new ResponsesAssembler(
          base,
          customNames,
          undefined,
          (request.include ?? []).includes("reasoning.encrypted_content"),
          request.reasoning?.exclude === true,
        );
      assembler.failOpen();
      finalResponse = buildResponse(assembler, {
        request,
        generationId,
        createdAt: Math.floor(startedAt / 1000),
        status: "failed",
        usage: null,
      });
      const failed = frameEvent(
        withSequence({
          type: "response.failed",
          response: finalResponse,
        } as Responses_StreamEvent_Type),
      );
      const error = frameEvent(
        withSequence({
          type: "error",
          code: typeof failure.code === "string" ? failure.code : null,
          message: boundedMessage(failure.message),
          param: null,
        }),
      );
      return failed + error;
    },
  };
}

const responsesSpec: ProtocolSpec<Responses_Response_Type> = {
  protocol: "openai-responses",
  errorResponse: openAIProtocolErrorResponse,
  captureResponse: (capture, body) => capture?.outputPayload(body),
  rewriteId: (body, generationId) => {
    body.id = responseIdFor(generationId);
  },
  frame: (payload) => payload,
  streamErrorFrame: responsesStreamErrorFrame,
  captureFinal: (capture, stream) => {
    const payload = stream.finalPayload?.();
    if (payload !== undefined) capture?.outputPayload(payload);
  },
};

/**
 * Route one Responses request over the Gateway pipeline. Stateful fields the Gateway does not
 * persist (`previous_response_id`, `store: true`, `background: true`) are refused via the
 * pipeline refusal (capture + explicit 400) before routing, never silently dropped.
 */
export async function createResponsesCompletion(
  request: Responses_RequestBody_Type,
  context: PipelineCompletionContext,
): Promise<Response> {
  let refusalMessage: string | undefined;
  if (request.previous_response_id) {
    refusalMessage = "previous_response_id is not supported by this Gateway.";
  } else if (request.store === true) {
    refusalMessage = "store: true is not supported by this Gateway.";
  } else if (request.background === true) {
    refusalMessage = "background: true is not supported by this Gateway.";
  }
  // A refused request never routes, so skip session hashing (and its deps) entirely.
  const session = refusalMessage
    ? Promise.resolve(undefined)
    : extractRoutingSessionFromTexts(
        responsesSessionTexts(request),
        context.headers,
        context.chat?.chatId,
        { workspace: context.workspaceId, secret: context.deps.config.authSecret },
        { prompt_cache_key: request.prompt_cache_key, session_id: request.session_id },
      );
  return runCompletion({
    context,
    spec: responsesSpec,
    model: request.model,
    stream: request.stream ?? false,
    serviceTier: request.service_tier,
    ...routingOptions(request),
    refusal: refusalMessage,
    session,
    clientSession: explicitClientSessionId(context.headers, {
      prompt_cache_key: request.prompt_cache_key,
      session_id: request.session_id,
    }),
    attemptNonStreaming: async (provider, settle, generationId, model) => ({
      ok: true,
      value: await ResponsesNonStreamingCompletion(
        model !== request.model ? { ...request, model } : request,
        provider,
        settle,
        generationId,
        context.signal,
      ),
    }),
    attemptStreaming: async (provider, settle, generationId, model) => ({
      ok: true,
      value: await ResponsesStreamCompletion(
        model !== request.model ? { ...request, model } : request,
        provider,
        settle,
        generationId,
        context.signal,
      ),
    }),
  });
}
