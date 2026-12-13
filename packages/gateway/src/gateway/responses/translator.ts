import {
  jsonSchema,
  tool,
  type LanguageModelUsage,
  type ModelMessage,
  type TextStreamPart,
  type ToolSet,
} from "ai";
import { openai } from "@ai-sdk/openai";

import type { RoutedProvider } from "../connector";
import { parseToolInput } from "../openai/translator";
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
} from "./types";

/** Response id for a pipeline generation id (`gen-<uuid>` → `resp_<uuid>`). */
function responseIdFor(generationId: string): string {
  return `resp_${generationId.replace(/^gen-/, "")}`;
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
      parts.push({ type: "text", text: part.text });
    } else if (part.type === "input_image") {
      if (part.image_url) {
        parts.push({ type: "image", image: new URL(part.image_url) } as UserPart);
      } else if (part.file_id) {
        throw new CompletionRequestError("input_image file_id is not supported.");
      }
    } else if (part.type === "input_file") {
      const data = part.file_data;
      const match = data ? /^data:([^;,]+);base64,(.*)$/s.exec(data) : null;
      if (!match) throw new CompletionRequestError("input_file requires base64 file_data.");
      parts.push({
        type: "file",
        data: match[2]!,
        mediaType: match[1]!,
        filename: part.filename,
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
        const text = inputTextParts(item.content);
        pushMessage({ role: "system", content: text ?? "" });
      } else if (item.role === "user") {
        if (typeof item.content === "string") {
          pushMessage({ role: "user", content: item.content });
        } else {
          const parts = userMessageParts(item.content);
          pushMessage({ role: "user", content: parts.length > 0 ? parts : "" });
        }
      } else {
        const text = typeof item.content === "string" ? item.content : inputTextParts(item.content);
        if (text) pendingAssistant.push({ type: "text", text });
      }
      continue;
    }
    if (item.type === "reasoning") {
      const text = (item.summary ?? []).map((part) => part.text).join("");
      pendingAssistant.push({
        type: "reasoning",
        text,
        providerOptions: {
          openai: {
            ...(item.id ? { itemId: item.id } : {}),
            ...(item.encrypted_content
              ? { reasoningEncryptedContent: item.encrypted_content }
              : {}),
          },
        },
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
            output: { type: "text", value: item.output },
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
            output: { type: "text", value: item.output },
          },
        ],
      } as ModelMessage);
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

function responsesToCanonical(
  request: Responses_RequestBody_Type,
  provider: RoutedProvider,
): CanonicalRequest {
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
    reasoning: request.reasoning?.effort ? { effort: request.reasoning.effort } : undefined,
    reasoningEffort: request.reasoning?.effort,
    serviceTier: request.service_tier,
    parallelToolCalls: request.parallel_tool_calls,
    promptCacheKey: request.prompt_cache_key,
    responseFormat: responsesFormat(format),
    present: {
      stop: false,
      topK: false,
      seed: false,
      presencePenalty: false,
      frequencyPenalty: false,
    },
  };
}

type BlockState =
  | { kind: "text"; id: string; text: string }
  | { kind: "reasoning"; id: string; text: string; encrypted?: string; summaryStarted: boolean }
  | { kind: "function"; id: string; callId: string; name: string; argsText: string }
  | { kind: "custom"; id: string; callId: string; name: string; inputText: string };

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
  finishReason: string | undefined;

  constructor(
    private readonly base: string,
    private readonly customNames: ReadonlySet<string>,
    private readonly emit?: (event: Responses_StreamEvent_Type) => void,
  ) {}

  private itemId(kind: string, index: number): string {
    const prefixes: Record<string, string> = { text: "msg", reasoning: "rs" };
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
          status === "completed"
            ? [{ type: "output_text", text: block.text, annotations: [] }]
            : [],
      };
    }
    if (block.kind === "reasoning") {
      return {
        id: block.id,
        type: "reasoning",
        status,
        summary: block.text ? [{ type: "summary_text", text: block.text }] : [],
        ...(block.encrypted ? { encrypted_content: block.encrypted } : {}),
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
    return this.blocks.map((block, index) => this.item(block, index, status));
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

  private closeBlock(index: number) {
    const block = this.blocks[index];
    if (!block) return;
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
    if (block.kind === "reasoning" && block.summaryStarted) {
      this.emit?.({
        type: "response.reasoning_summary_text.done",
        item_id: block.id,
        output_index: index,
        summary_index: 0,
        text: block.text,
      });
      this.emit?.({
        type: "response.reasoning_summary_part.done",
        item_id: block.id,
        output_index: index,
        summary_index: 0,
        part: { type: "summary_text", text: block.text },
      });
    }
    this.emit?.({
      type: "response.output_item.done",
      output_index: index,
      item: this.item(block, index, "completed"),
    });
  }

  /** Close every block still open (streaming only emits their done events). */
  closeOpen() {
    for (const index of [...this.open.values()].sort((a, b) => a - b)) this.closeBlock(index);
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
          this.closeBlock(index);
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
        const index = this.blocks.length;
        const id = providerField(part, "openai", "itemId") ?? this.itemId("reasoning", index);
        this.openBlock(part.id, { kind: "reasoning", id, text: "", summaryStarted: false }, index);
        break;
      }
      case "reasoning-delta": {
        const index = this.open.get(part.id);
        const block = index === undefined ? undefined : this.blocks[index];
        if (block?.kind !== "reasoning" || !part.text || part.text === "[REDACTED]") break;
        settlement.markOutput();
        if (!block.summaryStarted) {
          block.summaryStarted = true;
          this.emit?.({
            type: "response.reasoning_summary_part.added",
            item_id: block.id,
            output_index: index!,
            summary_index: 0,
            part: { type: "summary_text", text: "" },
          });
        }
        block.text += part.text;
        this.emit?.({
          type: "response.reasoning_summary_text.delta",
          item_id: block.id,
          output_index: index!,
          summary_index: 0,
          delta: part.text,
        });
        break;
      }
      case "reasoning-end": {
        const index = this.open.get(part.id);
        const block = index === undefined ? undefined : this.blocks[index];
        if (index === undefined || block?.kind !== "reasoning") break;
        block.encrypted =
          providerField(part, "openai", "reasoningEncryptedContent") ?? block.encrypted;
        this.closeBlock(index);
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

function buildResponse(
  assembler: ResponsesAssembler,
  args: {
    request: Responses_RequestBody_Type;
    generationId: string;
    createdAt: number;
    status: string;
    usage: ResponsesUsage_Type | null;
  },
): Responses_Response_Type {
  return {
    id: responseIdFor(args.generationId),
    object: "response",
    created_at: args.createdAt,
    status: args.status,
    error: null,
    incomplete_details: null,
    model: args.request.model,
    output: args.status === "completed" ? assembler.output() : [],
    parallel_tool_calls: args.request.parallel_tool_calls ?? true,
    tool_choice: (args.request.tool_choice ?? "auto") as Responses_Response_Type["tool_choice"],
    tools: [],
    temperature: args.request.temperature ?? null,
    top_p: args.request.top_p ?? null,
    max_output_tokens: args.request.max_output_tokens ?? null,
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
  const rawFacts: { serviceTier?: string; cacheWrite1h?: number } = {};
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
    cacheTtls: new Set(),
    providerDispatched: () => providerDispatched,
    genId: () => responseIdFor(generationId),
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
  const assembler = new ResponsesAssembler(generationId.replace(/^gen-/, ""), customNames);
  try {
    for await (const part of result.stream) assembler.handle(part, settlement);
  } catch (error) {
    settlement.markError(error);
    await settlement.settle();
    throwStreamError(error, settlement.hasOutput);
  }
  const response = buildResponse(assembler, {
    request,
    generationId,
    createdAt: Math.floor(startedAt / 1000),
    status: "completed",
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
  const base = generationId.replace(/^gen-/, "");
  const stream = new ReadableStream<string>({
    async start(controller) {
      let buffered: Responses_StreamEvent_Type[] = [];
      let opened = false;
      const assembler = new ResponsesAssembler(base, customNames, (event) => buffered.push(event));
      const flush = () => {
        for (const event of buffered) controller.enqueue(frameEvent(event));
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
        controller.enqueue(frameEvent({ type: "response.created", response: inProgress() }));
        controller.enqueue(frameEvent({ type: "response.in_progress", response: inProgress() }));
      };
      try {
        for await (const part of result.stream) {
          assembler.handle(part, settlement);
          if (isContentPart(part)) open();
          flush();
        }
        open();
        assembler.closeOpen();
        finalResponse = buildResponse(assembler, {
          request,
          generationId,
          createdAt: Math.floor(startedAt / 1000),
          status: "completed",
          usage: responsesUsage(await result.usage),
        });
        flush();
        controller.enqueue(frameEvent({ type: "response.completed", response: finalResponse }));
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
  return { stream, finalPayload: () => finalResponse };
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

function refusal(message: string): Response {
  return Response.json({ error: { message, code: 400 } }, { status: 400 });
}

/**
 * Route one Responses request over the Gateway pipeline. Stateful fields the Gateway does not
 * persist (`previous_response_id`, `store: true`, `background: true`) are refused with explicit
 * 400s before routing, never silently dropped.
 */
export async function createResponsesCompletion(
  request: Responses_RequestBody_Type,
  context: PipelineCompletionContext,
): Promise<Response> {
  if (request.previous_response_id) {
    return refusal("previous_response_id is not supported by this Gateway.");
  }
  if (request.store === true) {
    return refusal("store: true is not supported by this Gateway.");
  }
  if (request.background === true) {
    return refusal("background: true is not supported by this Gateway.");
  }
  const session = extractRoutingSessionFromTexts(
    responsesSessionTexts(request),
    context.headers,
    context.chat?.chatId,
    { workspace: context.workspaceId, secret: context.deps.config.authSecret },
    { prompt_cache_key: request.prompt_cache_key },
  );
  return runCompletion({
    context,
    spec: responsesSpec,
    model: request.model,
    stream: request.stream ?? false,
    serviceTier: request.service_tier,
    session,
    clientSession: explicitClientSessionId(context.headers, {
      prompt_cache_key: request.prompt_cache_key,
    }),
    attemptNonStreaming: async (provider, settle, generationId) => ({
      ok: true,
      value: await ResponsesNonStreamingCompletion(
        request,
        provider,
        settle,
        generationId,
        context.signal,
      ),
    }),
    attemptStreaming: async (provider, settle, generationId) => ({
      ok: true,
      value: await ResponsesStreamCompletion(
        request,
        provider,
        settle,
        generationId,
        context.signal,
      ),
    }),
  });
}
