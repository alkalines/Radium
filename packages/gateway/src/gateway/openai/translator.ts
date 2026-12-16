import {
  jsonSchema,
  type ModelMessage,
  tool,
  toUIMessageStream,
  type UIMessageChunk,
  type ToolSet,
} from "ai";
import { openai } from "@ai-sdk/openai";
import * as z from "zod";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import type { RoutedProvider } from "../connector";
import {
  CompletionRequestError,
  CompletionStreamError,
  GenerationSettlement,
  createAISDKStream,
  settlementMetadata,
  type CanonicalRequest,
  type CompletionOptions,
  type RawFacts,
  type genCallbackType,
} from "../pipeline";
import { mediaTypeForName, mediaTypeForUrl, mediaUrl } from "../media";
import { routerReasoning } from "../reasoning";
import { ReasoningDetail } from "./messages";

export { CompletionRequestError, CompletionStreamError } from "../pipeline";
export type { CompletionOptions, genCallbackType } from "../pipeline";
import type {
  ChatCompletions_NotStreaming_ResponseBody_Type,
  ChatCompletions_RequestBody_Type,
  ChatCompletions_Streaming_Chunk_Type,
} from "./types";

/**
 * Read a stream one chunk at a time, releasing (not canceling) the reader lock when iteration
 * ends, so the settlement in `finally` still sees the underlying stream's own end.
 */
async function* readChunks<T>(stream: ReadableStream<T>): AsyncGenerator<T> {
  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

/** Keep the raw AI SDK error for routing while the UI stream carries only its message. */
function captureStreamError(onError: (error: unknown) => void) {
  return (error: unknown) => {
    onError(error);
    return error instanceof Error ? error.message : String(error);
  };
}

function parseTools(request: ChatCompletions_RequestBody_Type, provider: RoutedProvider) {
  const tools: ToolSet = {};
  const choice = request.tool_choice;
  const allowed =
    typeof choice === "object" && choice.type === "allowed_tools"
      ? new Set(
          choice.allowed_tools.tools.map((entry) =>
            entry.type === "function" ? entry.function.name : entry.custom.name,
          ),
        )
      : undefined;
  for (const definition of request.tools ?? []) {
    const name = definition.type === "function" ? definition.function.name : definition.custom.name;
    if (allowed && !allowed.has(name)) continue;
    if (definition.type === "function") {
      tools[name] = tool({
        description: definition.function.description,
        inputSchema: jsonSchema(
          definition.function.parameters ?? { type: "object", properties: {} },
        ),
        ...(definition.function.strict !== undefined ? { strict: definition.function.strict } : {}),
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
      const format = definition.custom.format;
      tools[name] = openai.tools.customTool({
        description: definition.custom.description,
        format: format?.type === "grammar" ? { type: "grammar", ...format.grammar } : format,
      });
    }
  }
  if (allowed && [...allowed].some((name) => !(name in tools))) {
    throw new CompletionRequestError("allowed_tools must refer to declared tools.");
  }
  return tools;
}

function parseToolChoice(request: ChatCompletions_RequestBody_Type) {
  const choice = request.tool_choice;
  if (choice == null) return undefined;
  if (typeof choice === "string") {
    if (choice !== "auto" && choice !== "none" && choice !== "required") {
      throw new CompletionRequestError("Unsupported tool_choice.");
    }
    return choice;
  }
  if (choice.type === "allowed_tools") return choice.allowed_tools.mode;
  return {
    type: "tool" as const,
    toolName: choice.type === "function" ? choice.function.name : choice.custom.name,
  };
}

export function openAIToModelMessages(
  messages: ChatCompletions_RequestBody_Type["messages"],
): ModelMessage[] {
  const toolNamesByCallId = new Map<string, string>();

  return messages.flatMap<ModelMessage>((message) => {
    if (message.role === "developer" || message.role === "system") {
      if (typeof message.content === "string") return { role: "system", content: message.content };
      return message.content.map((part) => ({
        role: "system" as const,
        content: part.text,
        ...(part.cache_control
          ? {
              providerOptions: {
                anthropic: { cacheControl: part.cache_control },
                openrouter: { cacheControl: part.cache_control },
              },
            }
          : {}),
      }));
    }

    if (message.role === "user") {
      return {
        role: "user",
        content:
          typeof message.content === "string"
            ? message.content
            : message.content.map(
                (
                  part,
                ): Extract<
                  Extract<ModelMessage, { role: "user" }>["content"],
                  unknown[]
                >[number] => {
                  if (part.type === "text" && "text" in part)
                    return {
                      type: "text" as const,
                      text: part.text,
                      ...(part.cache_control
                        ? {
                            providerOptions: {
                              anthropic: { cacheControl: part.cache_control },
                              openrouter: { cacheControl: part.cache_control },
                            },
                          }
                        : {}),
                    };
                  if ("image_url" in part) {
                    const value = part.image_url.url;
                    const inline = /^data:image\/[^;,]+;base64,/i.test(value);
                    return {
                      type: "image" as const,
                      image: inline ? new URL(value) : mediaUrl(value),
                      ...(part.image_url.detail
                        ? { providerOptions: { openai: { imageDetail: part.image_url.detail } } }
                        : {}),
                    };
                  }
                  if ("input_audio" in part) {
                    const value = part.input_audio.data;
                    if (!/^https?:\/\//i.test(value))
                      throw new CompletionRequestError(
                        "Inline audio is not supported; send audio as an HTTP(S) URL in input_audio.data.",
                      );
                    const url = mediaUrl(value);
                    return {
                      type: "file" as const,
                      data: url,
                      mediaType: mediaTypeForUrl(url, `audio/${part.input_audio.format}`),
                    };
                  }
                  if ("file" in part) {
                    const file = part.file;
                    const value = file.file_data ?? file.file_url;
                    if (value) {
                      if (/^data:/i.test(value)) {
                        const match = /^data:([^;,]+);base64,(.*)$/s.exec(value);
                        if (!match || !match[1]!.startsWith("image/"))
                          throw new CompletionRequestError(
                            "Inline file data is not supported for non-image files; send file_data as an HTTP(S) URL.",
                          );
                        return {
                          type: "file" as const,
                          data: match[2]!,
                          mediaType: match[1]!,
                          ...(file.filename ? { filename: file.filename } : {}),
                        };
                      }
                      const url = mediaUrl(value);
                      return {
                        type: "file" as const,
                        data: url,
                        mediaType:
                          mediaTypeForUrl(url, "") || mediaTypeForName(file.filename ?? ""),
                        ...(file.filename ? { filename: file.filename } : {}),
                      };
                    }
                    if (file.file_id)
                      throw new CompletionRequestError(
                        "file_id references are not supported; send the file as an HTTP(S) URL in file_data.",
                      );
                    throw new CompletionRequestError("Unsupported user content part or file ID.");
                  }
                  throw new CompletionRequestError("Unsupported user content part or file ID.");
                },
              ),
      } satisfies ModelMessage;
    }

    if (message.role === "assistant") {
      const content: Array<
        Extract<Extract<ModelMessage, { role: "assistant" }>["content"], unknown[]>[number]
      > = [];
      const text = openAIContentToText(message.content);

      if (text) {
        content.push({ type: "text", text });
      }
      const details = message.reasoning_details;
      if (details?.length) {
        for (const detail of details) {
          const text =
            typeof detail.text === "string"
              ? detail.text
              : typeof detail.summary === "string"
                ? detail.summary
                : "";
          const metadata = detail.provider_metadata;
          const { provider_metadata: _extension, ...fields } = detail;
          const canonical = z.record(z.string(), z.json().optional()).parse(fields);
          // Keep the client's full detail (format, index, summary, signature, data) for
          // OpenRouter replay; the pipeline aggregates every part's details message-wide.
          const native = {
            openrouter: { reasoning_details: [canonical] },
            ...(detail.format === "openai-responses-v1"
              ? {
                  openai: {
                    ...(detail.id ? { itemId: detail.id } : {}),
                    ...(typeof detail.data === "string"
                      ? { reasoningEncryptedContent: detail.data }
                      : {}),
                  },
                }
              : detail.format === "anthropic-claude-v1"
                ? {
                    anthropic: {
                      ...(typeof detail.data === "string" ? { redactedData: detail.data } : {}),
                      ...(typeof detail.signature === "string"
                        ? { signature: detail.signature }
                        : {}),
                    },
                  }
                : detail.format === "google-gemini-v1" && typeof detail.signature === "string"
                  ? { google: { signature: detail.signature } }
                  : {}),
          };
          if (!text && detail.format === "openai-responses-v1" && detail.id) {
            const previous = content.findLast(
              (part) =>
                part.type === "reasoning" && part.providerOptions?.openai?.itemId === detail.id,
            );
            if (previous?.type === "reasoning" && previous.providerOptions) {
              previous.providerOptions.openai = {
                ...previous.providerOptions.openai,
                ...(detail.id ? { itemId: detail.id } : {}),
                ...(typeof detail.data === "string"
                  ? { reasoningEncryptedContent: detail.data }
                  : {}),
              };
              const routerDetails = previous.providerOptions.openrouter?.reasoning_details;
              previous.providerOptions.openrouter = {
                reasoning_details: [
                  ...(Array.isArray(routerDetails) ? routerDetails : []),
                  canonical,
                ],
              };
              continue;
            }
          }
          content.push({
            type: "reasoning",
            text,
            providerOptions: metadata
              ? {
                  ...native,
                  ...z.record(z.string(), z.record(z.string(), z.json())).parse(metadata),
                }
              : native,
          });
        }
      } else if (message.reasoning_content ?? message.reasoning) {
        content.push({
          type: "reasoning",
          text: (message.reasoning_content ?? message.reasoning)!,
        });
      }

      for (const toolCall of message.tool_calls ?? []) {
        const toolName = "function" in toolCall ? toolCall.function.name : toolCall.custom.name;
        const inputText =
          "function" in toolCall ? toolCall.function.arguments : toolCall.custom.input;

        toolNamesByCallId.set(toolCall.id, toolName);
        content.push({
          type: "tool-call",
          toolCallId: toolCall.id,
          toolName,
          input: "function" in toolCall ? parseToolInput(inputText) : inputText,
          ...(toolCall.provider_metadata ? { providerOptions: toolCall.provider_metadata } : {}),
        });
      }

      return {
        role: "assistant",
        content: content.length > 0 ? content : "",
      } satisfies ModelMessage;
    }

    if (message.role === "tool") {
      const toolCallId = message.tool_call_id;
      if (!toolCallId) {
        throw new Error("Tool messages must include a tool_call_id.");
      }

      return {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId,
            toolName: toolNamesByCallId.get(toolCallId) ?? toolCallId,
            output: {
              type: "text",
              value: openAIContentToText(message.content),
            },
          },
        ],
      } satisfies ModelMessage;
    }

    const toolCallId = message.name;
    if (!toolCallId) {
      throw new Error("Function messages must include a name.");
    }

    return {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId,
          toolName: toolCallId,
          output: {
            type: "text",
            value: openAIContentToText(message.content),
          },
        },
      ],
    } satisfies ModelMessage;
  });
}

function openAIContentToText(content: unknown) {
  if (typeof content === "string") {
    return content;
  }

  if (!Array.isArray(content)) {
    return "";
  }

  return content
    .map((part) => {
      if (part && typeof part === "object" && "text" in part) {
        return typeof part.text === "string" ? part.text : "";
      }
      throw new CompletionRequestError("Unsupported non-text content in this message.");
    })
    .join("");
}

export function parseToolInput(input: string) {
  try {
    return JSON.parse(input);
  } catch {
    throw new CompletionRequestError("Function tool arguments must be valid JSON.");
  }
}
function finishReason(
  reason: string | undefined,
): "stop" | "length" | "content_filter" | "tool_calls" {
  if (reason === "length") return "length";
  if (reason === "content-filter") return "content_filter";
  if (reason === "tool-calls") return "tool_calls";
  return "stop";
}

/** Convert SDK continuation metadata into OpenRouter reasoning details without treating ciphertext as text. */
function opaqueReasoningDetails(
  metadata: LanguageModelV4CallOptions["providerOptions"],
  id: string,
  index: number,
): Array<z.infer<typeof ReasoningDetail>> {
  if (!metadata) return [];
  const routerDetails = metadata.openrouter?.reasoning_details;
  if (Array.isArray(routerDetails)) {
    return routerDetails.flatMap((detail) => {
      const parsed = ReasoningDetail.safeParse(detail);
      return parsed.success ? [{ ...parsed.data, provider_metadata: metadata }] : [];
    });
  }
  const continuation = routerReasoning(metadata);
  const encrypted =
    typeof metadata.openai?.reasoningEncryptedContent === "string"
      ? metadata.openai.reasoningEncryptedContent
      : continuation.encrypted;
  const redacted =
    typeof metadata.anthropic?.redactedData === "string"
      ? metadata.anthropic.redactedData
      : continuation.redacted;
  const data =
    typeof encrypted === "string" ? encrypted : typeof redacted === "string" ? redacted : undefined;
  if (data)
    return [
      {
        type: "reasoning.encrypted",
        id:
          typeof metadata.openai?.itemId === "string"
            ? metadata.openai.itemId
            : (continuation.id ?? id),
        index,
        data,
        format:
          typeof encrypted === "string"
            ? encrypted === continuation.encrypted && continuation.format
              ? continuation.format
              : "openai-responses-v1"
            : (continuation.format ?? "anthropic-claude-v1"),
        provider_metadata: metadata,
      },
    ];
  return continuation.signature
    ? [
        {
          type: "reasoning.text",
          id: continuation.id ?? id,
          index,
          signature: continuation.signature,
          format: continuation.format ?? "anthropic-claude-v1",
          provider_metadata: metadata,
        },
      ]
    : [];
}

/** Cache-control TTLs declared by a Chat Completions request (top level, messages and function tools). */
export function openAICacheTtls(reqData: ChatCompletions_RequestBody_Type) {
  const ttls: string[] = [];
  if (reqData.cache_control) ttls.push(reqData.cache_control.ttl ?? "5m");
  for (const message of reqData.messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if ("cache_control" in part && part.cache_control) ttls.push(part.cache_control.ttl ?? "5m");
    }
  }
  for (const definition of reqData.tools ?? []) {
    if (definition.type === "function" && definition.cache_control) {
      ttls.push(definition.cache_control.ttl ?? "5m");
    }
  }
  return new Set(ttls);
}

/** Request keys the pipeline refuses outright, in check order (first present wins). */
const UNSUPPORTED_KEYS = [
  "audio",
  "modalities",
  "prediction",
  "logit_bias",
  "logprobs",
  "top_logprobs",
  "plugins",
  "web_search_options",
  "functions",
  "function_call",
  "metadata",
  "safety_identifier",
] as const;

/**
 * Convert a Chat Completions request into the pipeline's canonical request. Tool building is
 * deferred to stream construction (custom-tool capability errors surface there, as before);
 * the trusted internal call keeps its already-provider-shaped prompt.
 */
export function openAIToCanonical(
  reqData: ChatCompletions_RequestBody_Type,
  provider: RoutedProvider,
  options?: CompletionOptions,
): CanonicalRequest {
  const messages = options?.internalCall
    ? (options.internalCall.prompt as unknown as ModelMessage[])
    : openAIToModelMessages(reqData.messages);
  const explicitCaching =
    reqData.cache_control !== undefined ||
    reqData.messages.some(
      (message) =>
        Array.isArray(message.content) &&
        message.content.some((part) => "cache_control" in part && part.cache_control),
    ) ||
    reqData.tools?.some((definition) => definition.type === "function" && definition.cache_control);
  return {
    messages,
    buildTools: () => parseTools(reqData, provider),
    toolChoice: parseToolChoice(reqData) as CanonicalRequest["toolChoice"],
    maxOutputTokens: reqData.max_completion_tokens ?? reqData.max_tokens ?? undefined,
    stopSequences:
      reqData.stop == null
        ? undefined
        : Array.isArray(reqData.stop)
          ? reqData.stop
          : [reqData.stop],
    temperature: reqData.temperature,
    topP: reqData.top_p,
    topK: reqData.top_k,
    seed: reqData.seed,
    presencePenalty: reqData.presence_penalty ?? undefined,
    frequencyPenalty: reqData.frequency_penalty ?? undefined,
    reasoning:
      reqData.reasoning_effort || reqData.reasoning
        ? {
            effort: reqData.reasoning?.effort ?? reqData.reasoning_effort,
            enabled: reqData.reasoning?.enabled ?? undefined,
            max_tokens: reqData.reasoning?.max_tokens ?? undefined,
            exclude: reqData.reasoning?.exclude ?? undefined,
          }
        : undefined,
    reasoningEffort: reqData.reasoning?.effort ?? reqData.reasoning_effort,
    reasoningSummary: reqData.reasoning?.summary ?? undefined,
    textVerbosity: reqData.verbosity ?? undefined,
    minP: reqData.min_p ?? undefined,
    topA: reqData.top_a ?? undefined,
    repetitionPenalty: reqData.repetition_penalty ?? undefined,
    cacheControl: reqData.cache_control,
    serviceTier: reqData.service_tier,
    user: reqData.user,
    parallelToolCalls: reqData.parallel_tool_calls,
    promptCacheKey: reqData.prompt_cache_key,
    responseFormat: reqData.response_format?.type === "text" ? undefined : reqData.response_format,
    explicitCaching,
    present: {
      stop: reqData.stop != null,
      topK: reqData.top_k != null,
      seed: reqData.seed != null,
      presencePenalty: reqData.presence_penalty != null,
      frequencyPenalty: reqData.frequency_penalty != null,
    },
    n: reqData.n,
    unsupportedKey: UNSUPPORTED_KEYS.find((key) => reqData[key] != null),
    storeRefused: reqData.store === true,
    streamObfuscation: reqData.stream_options?.include_obfuscation,
  };
}

/**
 * Adapt an OpenAI-compatible request to completion chunks using the AI SDK.
 * The returned stream ends with `[DONE]`; the caller frames its chunks for the
 * transport. Usage callback settlement is idempotent across completion and cancellation.
 */
export async function StreamCompletion(
  reqData: ChatCompletions_RequestBody_Type,
  provider: RoutedProvider,
  genCallback: genCallbackType,
  requestSignal?: AbortSignal | null,
  options?: CompletionOptions,
): Promise<ReadableStream<string>> {
  const abort = new AbortController();
  const requestStartedAt = Date.now();
  let providerDispatched = false;
  const rawFacts: RawFacts = {};
  const result = createAISDKStream(
    openAIToCanonical(reqData, provider, options),
    provider,
    requestSignal ? AbortSignal.any([abort.signal, requestSignal]) : abort.signal,
    {
      onProviderCall: () => {
        providerDispatched = true;
      },
      options,
      rawFacts,
    },
  );

  // Cancellation and generator finalization can both settle usage; the settlement
  // caches its promise so persistence and the generation callback run at most once.
  const settlement = new GenerationSettlement({
    result,
    rawFacts,
    cacheTtls: openAICacheTtls(reqData),
    providerDispatched: () => providerDispatched,
    genId: () => generationId,
    onSettled: genCallback,
    startedAt: requestStartedAt,
  });

  const aiSdkResponse = toUIMessageStream({
    stream: result.stream,
    onError: captureStreamError((error) => {
      settlement.markError(error);
    }),
  });
  const uiMessageChunks = (async function* () {
    try {
      yield* readChunks<UIMessageChunk>(aiSdkResponse);
    } finally {
      await settlement.settle();
    }
  })();
  const createdDateUnix = Math.floor(requestStartedAt / 1000);
  let generationId: string;
  let cancelled = false;
  return new ReadableStream({
    async start(controller) {
      const writeOpenAIChunk = (response: ChatCompletions_Streaming_Chunk_Type) => {
        if (cancelled) return;
        controller.enqueue(JSON.stringify(response));
      };

      const emittedToolCalls = new Set<string>();
      const timedToolCalls = new Set<string>();
      const toolIndexes = new Map<string, number>();
      const toolKinds = new Map<string, "function" | "custom">();
      const reasoningIndexes = new Map<string, number>();
      const emitDelta = (
        delta: ChatCompletions_Streaming_Chunk_Type["choices"][number]["delta"],
      ) => {
        writeOpenAIChunk({
          id: generationId || "not-available",
          created: createdDateUnix,
          model: reqData.model,
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta, finish_reason: null }],
        });
      };
      const customNames = new Set(
        (reqData.tools ?? [])
          .filter((entry) => entry.type === "custom")
          .map((entry) => entry.custom.name),
      );
      for await (const chunk of uiMessageChunks) {
        // https://ai-sdk.dev/docs/ai-sdk-ui/stream-protocol
        switch (chunk.type) {
          case "error":
            throw new CompletionStreamError(
              settlement.error ?? new Error(chunk.errorText),
              settlement.hasOutput,
            );
          case "reasoning-start":
          case "reasoning-delta":
          case "reasoning-end": {
            if (!generationId) generationId = chunk.id;
            let index = reasoningIndexes.get(chunk.id);
            if (index === undefined) {
              index = reasoningIndexes.size;
              reasoningIndexes.set(chunk.id, index);
            }
            const text =
              chunk.type === "reasoning-delta" && chunk.delta !== "[REDACTED]" ? chunk.delta : "";
            if (text) settlement.markOutput();
            const metadata = chunk.providerMetadata;
            const detail: z.infer<typeof ReasoningDetail> = {
              type:
                provider.info.npm === "@ai-sdk/openai" ||
                provider.info.npm === "@opencoredev/loginwithchatgpt-ai"
                  ? "reasoning.summary"
                  : "reasoning.text",
              id: chunk.id,
              index,
              ...(provider.info.npm === "@ai-sdk/openai" ||
              provider.info.npm === "@opencoredev/loginwithchatgpt-ai"
                ? {
                    format: "openai-responses-v1",
                    id:
                      typeof metadata?.openai?.itemId === "string"
                        ? metadata.openai.itemId
                        : chunk.id.replace(/:\d+$/, ""),
                  }
                : {}),
              ...(text && !reqData.reasoning?.exclude
                ? provider.info.npm === "@ai-sdk/openai" ||
                  provider.info.npm === "@opencoredev/loginwithchatgpt-ai"
                  ? { summary: text }
                  : { text }
                : {}),
              ...(typeof metadata?.anthropic?.signature === "string"
                ? { signature: metadata.anthropic.signature, format: "anthropic-claude-v1" }
                : typeof metadata?.google?.signature === "string"
                  ? { signature: metadata.google.signature, format: "google-gemini-v1" }
                  : routerReasoning(metadata).signature
                    ? {
                        signature: routerReasoning(metadata).signature,
                        ...(routerReasoning(metadata).format
                          ? { format: routerReasoning(metadata).format }
                          : {}),
                      }
                    : {}),
              ...(metadata ? { provider_metadata: metadata } : {}),
            };
            const opaque =
              chunk.type === "reasoning-end"
                ? opaqueReasoningDetails(metadata, chunk.id, index).map((item) => {
                    if (item.type === "reasoning.encrypted") return item;
                    const { text: _text, summary: _summary, ...snapshot } = item;
                    return snapshot;
                  })
                : [];
            emitDelta({
              role: "assistant",
              content: "",
              ...(text && !reqData.reasoning?.exclude ? { reasoning: text } : {}),
              reasoning_details: [detail, ...opaque],
            });
            break;
          }
          case "tool-input-start": {
            emittedToolCalls.add(chunk.toolCallId);
            const index = toolIndexes.size;
            toolIndexes.set(chunk.toolCallId, index);
            const kind = customNames.has(chunk.toolName) ? "custom" : "function";
            toolKinds.set(chunk.toolCallId, kind);
            emitDelta({
              role: "assistant",
              content: "",
              tool_calls: [
                {
                  id: chunk.toolCallId,
                  index,
                  type: kind,
                  ...(kind === "custom"
                    ? { custom: { name: chunk.toolName, input: "" } }
                    : { function: { name: chunk.toolName, arguments: "" } }),
                  ...(chunk.providerMetadata ? { provider_metadata: chunk.providerMetadata } : {}),
                },
              ],
            });
            break;
          }
          case "tool-input-delta": {
            if (chunk.inputTextDelta) {
              settlement.markOutput();
              timedToolCalls.add(chunk.toolCallId);
            }
            const index = toolIndexes.get(chunk.toolCallId);
            if (index === undefined)
              throw new CompletionStreamError(
                new Error("Tool input arrived before its start."),
                settlement.hasOutput,
              );
            const kind = toolKinds.get(chunk.toolCallId) ?? "function";
            emitDelta({
              role: "assistant",
              content: "",
              tool_calls: [
                {
                  index,
                  type: kind,
                  ...(kind === "custom"
                    ? { custom: { input: chunk.inputTextDelta } }
                    : { function: { arguments: chunk.inputTextDelta } }),
                },
              ],
            });
            break;
          }
          case "tool-input-available": {
            if (!timedToolCalls.has(chunk.toolCallId)) settlement.markOutput();
            if (!emittedToolCalls.has(chunk.toolCallId)) {
              const index = toolIndexes.size;
              toolIndexes.set(chunk.toolCallId, index);
              const kind = customNames.has(chunk.toolName) ? "custom" : "function";
              const input =
                kind === "custom" && typeof chunk.input === "string"
                  ? chunk.input
                  : JSON.stringify(chunk.input);
              emitDelta({
                role: "assistant",
                content: "",
                tool_calls: [
                  {
                    id: chunk.toolCallId,
                    index,
                    type: kind,
                    ...(kind === "custom"
                      ? { custom: { name: chunk.toolName, input } }
                      : { function: { name: chunk.toolName, arguments: input } }),
                    ...(chunk.providerMetadata
                      ? { provider_metadata: chunk.providerMetadata }
                      : {}),
                  },
                ],
              });
            } else if (chunk.providerMetadata) {
              const kind = toolKinds.get(chunk.toolCallId) ?? "function";
              emitDelta({
                role: "assistant",
                content: "",
                tool_calls: [
                  {
                    index: toolIndexes.get(chunk.toolCallId)!,
                    type: kind,
                    provider_metadata: chunk.providerMetadata,
                    ...(kind === "custom"
                      ? { custom: { input: "" } }
                      : { function: { arguments: "" } }),
                  },
                ],
              });
            }
            break;
          }
          case "text-delta":
            if (!generationId) generationId = chunk.id;
            if (chunk.delta) settlement.markOutput();
            writeOpenAIChunk({
              id: generationId || "not-available",
              created: createdDateUnix,
              model: reqData.model,
              object: "chat.completion.chunk",
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    content: chunk.delta,
                  },
                  finish_reason: null,
                  logprobs: null,
                },
              ],
            });
            break;
          case "finish": {
            const metadata = { ...(await settlementMetadata(result)), ...rawFacts };
            writeOpenAIChunk({
              id: generationId || "not-available",
              created: createdDateUnix,
              model: reqData.model,
              object: "chat.completion.chunk",
              ...(metadata.serviceTier ? { service_tier: metadata.serviceTier } : {}),
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: "" },
                  finish_reason: finishReason(chunk.finishReason),
                },
              ],
            });
            if (reqData.stream_options?.include_usage) {
              const usage = await result.usage;
              writeOpenAIChunk({
                id: generationId || "not-available",
                created: createdDateUnix,
                model: reqData.model,
                object: "chat.completion.chunk",
                choices: [],
                ...(metadata.serviceTier ? { service_tier: metadata.serviceTier } : {}),
                usage: {
                  prompt_tokens: usage.inputTokens ?? 0,
                  completion_tokens: usage.outputTokens ?? 0,
                  total_tokens: usage.totalTokens ?? 0,
                  completion_tokens_details: {
                    reasoning_tokens: usage.outputTokenDetails.reasoningTokens,
                  },
                  prompt_tokens_details: {
                    cached_tokens: usage.inputTokenDetails.cacheReadTokens,
                    cache_write_tokens: usage.inputTokenDetails.cacheWriteTokens,
                  },
                },
              });
            }
            break;
          }
        }
      }

      // End of the stream. A cancelled stream must not be written to again; the
      // pipeline owns cancellation from here and settlement runs in cancel().
      if (!cancelled) {
        controller.enqueue("[DONE]");
        controller.close();
      }
    },
    async cancel(reason?) {
      cancelled = true;
      abort.abort(reason);
      await settlement.settle();
    },
  });
}

/** Adapt an OpenAI-compatible request to a non-streaming completion response using the AI SDK. */
export async function NonStreamingCompletion(
  reqData: ChatCompletions_RequestBody_Type,
  provider: RoutedProvider,
  genCallback: genCallbackType,
  requestSignal?: AbortSignal | null,
  options?: CompletionOptions,
): Promise<ChatCompletions_NotStreaming_ResponseBody_Type> {
  const abort = new AbortController();
  const requestStartedAt = Date.now();
  let providerDispatched = false;
  const rawFacts: RawFacts = {};
  const result = createAISDKStream(
    openAIToCanonical(reqData, provider, options),
    provider,
    requestSignal ? AbortSignal.any([abort.signal, requestSignal]) : abort.signal,
    {
      onProviderCall: () => {
        providerDispatched = true;
      },
      options,
      rawFacts,
    },
  );

  // Keep settlement idempotent because generator cleanup can happen on both
  // normal completion and cancellation.
  const settlement = new GenerationSettlement({
    result,
    rawFacts,
    cacheTtls: openAICacheTtls(reqData),
    providerDispatched: () => providerDispatched,
    genId: () => openAIResponse.id || undefined,
    onSettled: genCallback,
    startedAt: requestStartedAt,
  });

  const aiSdkResponse = toUIMessageStream({
    stream: result.stream,
    onError: captureStreamError((error) => {
      settlement.markError(error);
    }),
  });
  const uiMessageChunks = (async function* () {
    try {
      yield* readChunks<UIMessageChunk>(aiSdkResponse);
    } finally {
      await settlement.settle();
    }
  })();

  const createdDateUnix = Math.floor(requestStartedAt / 1000);

  const openAIResponse: ChatCompletions_NotStreaming_ResponseBody_Type = {
    created: createdDateUnix,
    model: reqData.model,
    object: "chat.completion",
    choices: [
      {
        index: 0,
        finish_reason: null,
        message: {
          content: null,
          role: "assistant",
          reasoning: null,
        },
      },
    ],
    id: "",
    usage: {},
  };
  const choice = openAIResponse.choices[0]!;
  const reasoningParts = new Map<string, z.infer<typeof ReasoningDetail>>();
  const customNames = new Set(
    (reqData.tools ?? [])
      .filter((entry) => entry.type === "custom")
      .map((entry) => entry.custom.name),
  );

  for await (const chunk of uiMessageChunks) {
    // https://ai-sdk.dev/docs/ai-sdk-ui/stream-protocol
    switch (chunk.type) {
      case "error":
        throw new CompletionStreamError(
          settlement.error ?? new Error(chunk.errorText),
          settlement.hasOutput,
        );
      case "reasoning-start":
      case "reasoning-delta":
      case "reasoning-end": {
        if (!openAIResponse.id) openAIResponse.id = chunk.id;
        let detail = reasoningParts.get(chunk.id);
        if (!detail) {
          detail =
            provider.info.npm === "@ai-sdk/openai" ||
            provider.info.npm === "@opencoredev/loginwithchatgpt-ai"
              ? { type: "reasoning.summary", id: chunk.id, index: reasoningParts.size, summary: "" }
              : { type: "reasoning.text", id: chunk.id, index: reasoningParts.size, text: "" };
          reasoningParts.set(chunk.id, detail);
          if (detail.type === "reasoning.summary") {
            detail.format = "openai-responses-v1";
            detail.id =
              typeof chunk.providerMetadata?.openai?.itemId === "string"
                ? chunk.providerMetadata.openai.itemId
                : chunk.id.replace(/:\d+$/, "");
          }
        }
        if (chunk.providerMetadata) detail.provider_metadata = chunk.providerMetadata;
        if (typeof chunk.providerMetadata?.anthropic?.signature === "string") {
          detail.signature = chunk.providerMetadata.anthropic.signature;
          detail.format = "anthropic-claude-v1";
        } else if (typeof chunk.providerMetadata?.google?.signature === "string") {
          detail.signature = chunk.providerMetadata.google.signature;
          detail.format = "google-gemini-v1";
        } else if (routerReasoning(chunk.providerMetadata).signature) {
          detail.signature = routerReasoning(chunk.providerMetadata).signature;
          if (routerReasoning(chunk.providerMetadata).format)
            detail.format = routerReasoning(chunk.providerMetadata).format;
        }
        if (chunk.type === "reasoning-delta" && chunk.delta !== "[REDACTED]") {
          if (chunk.delta) settlement.markOutput();
          if (!reqData.reasoning?.exclude) {
            const field = detail.type === "reasoning.summary" ? "summary" : "text";
            detail[field] = String(detail[field] ?? "") + chunk.delta;
            choice.message.reasoning = (choice.message.reasoning ?? "") + chunk.delta;
          }
        }
        const opaque =
          chunk.type === "reasoning-end"
            ? opaqueReasoningDetails(chunk.providerMetadata, chunk.id, Number(detail.index))
            : [];
        for (const part of opaque)
          reasoningParts.set(`${chunk.id}:opaque:${reasoningParts.size}`, part);
        choice.message.reasoning_details = [...reasoningParts.values()];
        break;
      }
      case "text-start":
        if (openAIResponse.id === "") openAIResponse.id = chunk.id;
        choice.message.content ??= "";
        break;
      case "text-delta":
        if (chunk.delta) settlement.markOutput();
        if (openAIResponse.id === "") openAIResponse.id = chunk.id;
        choice.message.content = (choice.message.content ?? "") + chunk.delta;
        break;
      case "tool-input-available": {
        settlement.markOutput();
        const calls = (choice.message.tool_calls ??= []);
        if (customNames.has(chunk.toolName)) {
          if (typeof chunk.input !== "string")
            throw new CompletionStreamError(new Error("Custom tool input must be a string."), true);
          calls.push({
            type: "custom",
            id: chunk.toolCallId,
            custom: { name: chunk.toolName, input: chunk.input },
            ...(chunk.providerMetadata ? { provider_metadata: chunk.providerMetadata } : {}),
          });
        } else {
          calls.push({
            type: "function",
            id: chunk.toolCallId,
            function: { name: chunk.toolName, arguments: JSON.stringify(chunk.input) },
            ...(chunk.providerMetadata ? { provider_metadata: chunk.providerMetadata } : {}),
          });
        }
        break;
      }
      case "finish": {
        const generationUsage = await result.usage;
        choice.finish_reason = finishReason(chunk.finishReason);
        const metadata = { ...(await settlementMetadata(result)), ...rawFacts };
        if (metadata.serviceTier) openAIResponse.service_tier = metadata.serviceTier;

        openAIResponse.usage = {
          completion_tokens: generationUsage.outputTokens || 0,
          completion_tokens_details: {
            reasoning_tokens: generationUsage.outputTokenDetails.reasoningTokens,
          },
          prompt_tokens: generationUsage.inputTokens || 0,
          prompt_tokens_details: {
            cached_tokens: generationUsage.inputTokenDetails.cacheReadTokens,
            cache_write_tokens: generationUsage.inputTokenDetails.cacheWriteTokens,
          },
          total_tokens: generationUsage.totalTokens || 0,
        };
        break;
      }
    }
  }

  return openAIResponse!;
}
