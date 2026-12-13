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
  createAISDKStream,
  runCompletion,
  throwStreamError,
  type CanonicalRequest,
  type PipelineCompletionContext,
  type ProtocolSpec,
  type TranslatorStream,
  type genCallbackType,
} from "../pipeline";
import { GatewayRequestError } from "../routable";
import { RoutingError } from "../routing/execute";
import { boundedMessage, type UpstreamFailure } from "../routing/failures";
import { extractRoutingSessionFromTexts, explicitClientSessionId } from "../routing/session";
import {
  googleStatusName,
  type InteractionsContentBlock_Type,
  type InteractionsInputItem_Type,
  type InteractionsStep_Type,
  type Interactions_StreamEvent_Type,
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

function userParts(blocks: InteractionsContentBlock_Type[] | undefined): UserPart[] {
  const parts: UserPart[] = [];
  for (const block of blocks ?? []) {
    if (block.type === "text") {
      parts.push({ type: "text", text: block.text });
    } else if (block.type === "image") {
      if (block.data) {
        parts.push({
          type: "image",
          image: block.data,
          mediaType: block.mime_type,
        } as UserPart);
      } else if (block.uri) {
        parts.push({ type: "image", image: new URL(block.uri) } as UserPart);
      } else {
        throw new CompletionRequestError("Image blocks require data or a uri.");
      }
    } else {
      throw new CompletionRequestError(`Unsupported content block type ${block.type}.`);
    }
  }
  return parts;
}

function systemText(request: Interactions_RequestBody_Type): string | undefined {
  const system = request.system_instruction;
  if (typeof system === "string") return system || undefined;
  if (Array.isArray(system)) return contentBlocksText(system);
  return system ? contentBlocksText(system.content) : undefined;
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

function toolResultOutput(
  item: Extract<InteractionsInputItem_Type, { type: "function_result" }>,
): { type: "text" | "error-text"; value: string } | { type: "content"; value: UserPart[] } {
  const result = item.result;
  let output:
    | { type: "text" | "error-text"; value: string }
    | { type: "content"; value: UserPart[] };
  if (typeof result === "string" || result === undefined) {
    output = { type: "text", value: result ?? "" };
  } else if (Array.isArray(result)) {
    const blocks = result as InteractionsContentBlock_Type[];
    if (blocks.every((block) => block.type === "text")) {
      output = { type: "text", value: contentBlocksText(blocks) ?? "" };
    } else {
      output = { type: "content", value: userParts(blocks) };
    }
  } else {
    output = { type: "text", value: JSON.stringify(result) };
  }
  if (item.is_error) {
    const text =
      output.type === "content"
        ? output.value.map((part) => (part.type === "text" ? part.text : "")).join("")
        : output.value;
    return { type: "error-text", value: text };
  }
  return output;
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
      const text = contentBlocksText(item.content);
      if (text) pendingAssistant.push({ type: "text", text });
    } else if (item.type === "thought") {
      flushUser();
      const text = (item.summary ?? [])
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n");
      pendingAssistant.push({
        type: "reasoning",
        text,
        ...(item.signature ? { providerOptions: { google: { signature: item.signature } } } : {}),
      } as AssistantPart);
    } else if (item.type === "function_call") {
      flushUser();
      toolNamesByCallId.set(item.id, item.name);
      pendingAssistant.push({
        type: "tool-call",
        toolCallId: item.id,
        toolName: item.name,
        input: item.arguments ?? {},
      } as AssistantPart);
    } else if (item.type === "function_result") {
      flushAssistant();
      flushUser();
      const callId = item.call_id ?? item.id;
      if (!callId) {
        throw new CompletionRequestError("function_result steps require a call_id.");
      }
      messages.push({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: callId,
            toolName: item.name ?? toolNamesByCallId.get(callId) ?? callId,
            output: toolResultOutput(item),
          },
        ],
      } as ModelMessage);
    } else {
      throw new CompletionRequestError(`Unsupported input step type ${item.type}.`);
    }
  }
  flushUser();
  flushAssistant();
  return messages;
}

function interactionsReasoning(
  thinking: { thinking_budget?: number; thinking_level?: string } | undefined,
) {
  if (thinking?.thinking_budget !== undefined) {
    return { enabled: thinking.thinking_budget > 0, max_tokens: thinking.thinking_budget };
  }
  if (thinking?.thinking_level) return { effort: thinking.thinking_level };
  return undefined;
}

/** Convert an Interactions request for one routed attempt into the canonical pipeline request. */
export function interactionsToCanonical(request: Interactions_RequestBody_Type): CanonicalRequest {
  const generation = request.generation_config;
  const thinking = generation?.thinking_config;
  return {
    messages: interactionsToModelMessages(request),
    buildTools: () => {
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
    maxOutputTokens: generation?.max_output_tokens,
    stopSequences: generation?.stop_sequences,
    temperature: generation?.temperature,
    topP: generation?.top_p,
    topK: generation?.top_k,
    seed: generation?.seed,
    reasoning: interactionsReasoning(thinking),
    reasoningEffort: thinking?.thinking_level,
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

type BlockState =
  | { kind: "thought"; text: string; signature?: string }
  | { kind: "text"; text: string }
  | { kind: "function"; id: string; name: string; argsText: string; input?: unknown };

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
  return (
    providerField(part, "google", "signature") ?? providerField(part, "anthropic", "signature")
  );
}

/** Accumulates SDK stream parts into Interaction steps, emitting step events when streaming. */
class InteractionsAssembler {
  readonly blocks: BlockState[] = [];
  private readonly open = new Map<string, number>();
  finishReason: string | undefined;

  constructor(private readonly emit?: (event: Interactions_StreamEvent_Type) => void) {}

  private step(block: BlockState): InteractionsStep_Type {
    if (block.kind === "thought") {
      return {
        type: "thought",
        ...(block.signature ? { signature: block.signature } : {}),
        ...(block.text ? { summary: [{ type: "text" as const, text: block.text }] } : {}),
      };
    }
    if (block.kind === "text") {
      return { type: "model_output", content: [{ type: "text", text: block.text }] };
    }
    return {
      type: "function_call",
      id: block.id,
      name: block.name,
      arguments: toolArguments(block),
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
      step = { type: "function_call", id: block.id, name: block.name, arguments: {} };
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
      case "text-start":
        this.openBlock(part.id, { kind: "text", text: "" });
        break;
      case "text-delta": {
        const index = this.open.get(part.id);
        const block = index === undefined ? undefined : this.blocks[index];
        if (block?.kind !== "text") break;
        if (part.text) settlement.markOutput();
        block.text += part.text;
        if (part.text) {
          this.emit?.({
            event_type: "step.delta",
            index: index!,
            delta: { type: "text", text: part.text },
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
      case "reasoning-start":
        this.openBlock(part.id, {
          kind: "thought",
          text: "",
          signature: thoughtSignature(part),
        });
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
        const signature = thoughtSignature(part) ?? block.signature;
        if (signature) {
          block.signature = signature;
          this.emit?.({
            event_type: "step.delta",
            index,
            delta: { type: "thought_signature", signature },
          });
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
      case "tool-input-start":
        this.openBlock(part.id, {
          kind: "function",
          id: part.id,
          name: part.toolName,
          argsText: "",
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
            if (!block.argsText) {
              block.argsText = text;
              this.emit?.({
                event_type: "step.delta",
                index,
                delta: { type: "arguments_delta", arguments: text },
              });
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
          });
          this.emit?.({
            event_type: "step.delta",
            index: at,
            delta: { type: "arguments_delta", arguments: text },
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

function interactionsUsage(usage: LanguageModelUsage): InteractionsUsage_Type {
  const input = usage.inputTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  const reasoning = usage.outputTokenDetails.reasoningTokens;
  const cached = usage.inputTokenDetails.cacheReadTokens;
  return {
    total_tokens: usage.totalTokens ?? input + output,
    total_input_tokens: input,
    total_output_tokens: output,
    ...(cached != null ? { total_cached_tokens: cached } : {}),
    ...(reasoning != null ? { total_thought_tokens: reasoning } : {}),
  };
}

function buildInteraction(
  assembler: InteractionsAssembler,
  args: {
    request: Interactions_RequestBody_Type;
    generationId: string;
    startedAt: number;
    usage: InteractionsUsage_Type | null;
  },
): Interactions_Response_Type {
  const now = new Date(args.startedAt).toISOString();
  return {
    id: args.generationId,
    object: "interaction",
    model: args.request.model,
    status: assembler.finishReason === "tool-calls" ? "requires_action" : "completed",
    created: now,
    updated: now,
    steps: assembler.steps(),
    usage: args.usage,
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
  const rawFacts: { serviceTier?: string; cacheWrite1h?: number } = {};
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
    cacheTtls: new Set(),
    providerDispatched: () => providerDispatched,
    genId: () => generationId,
    onSettled: settle,
    startedAt,
  });
  return { abort, startedAt, result, settlement };
}

/** Adapt an Interactions request to a non-streaming Interaction using the AI SDK. */
export async function InteractionsNonStreamingCompletion(
  request: Interactions_RequestBody_Type,
  provider: RoutedProvider,
  settle: genCallbackType,
  generationId: string,
  requestSignal?: AbortSignal | null,
): Promise<Interactions_Response_Type> {
  const { result, settlement, startedAt } = runAttempts(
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
    usage: interactionsUsage(await result.usage),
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
): Promise<TranslatorStream> {
  const { abort, result, settlement, startedAt } = runAttempts(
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
              model: request.model,
            },
          }),
        );
      };
      try {
        for await (const part of result.stream) {
          assembler.handle(part, settlement);
          if (isContentPart(part)) open();
          flush();
        }
        open();
        assembler.closeOpen();
        const usage = interactionsUsage(await result.usage);
        finalInteraction = buildInteraction(assembler, {
          request,
          generationId,
          startedAt,
          usage,
        });
        flush();
        controller.enqueue(
          frameEvent({
            event_type: "interaction.completed",
            interaction: {
              id: generationId,
              status: finalInteraction.status,
              object: "interaction",
              model: request.model,
              usage,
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
 * Route one Interactions request over the Gateway pipeline. The surface is stateless in v1:
 * `previous_interaction_id` and `background: true` are refused with explicit 400s before
 * routing, never silently dropped.
 */
export async function createInteractionsCompletion(
  request: Interactions_RequestBody_Type,
  context: PipelineCompletionContext,
): Promise<Response> {
  if (request.previous_interaction_id) {
    return Response.json(
      googleErrorBody("previous_interaction_id is not supported by this Gateway.", 400),
      { status: 400 },
    );
  }
  if (request.background === true) {
    return Response.json(
      googleErrorBody("background: true is not supported by this Gateway.", 400),
      {
        status: 400,
      },
    );
  }
  const session = extractRoutingSessionFromTexts(
    interactionsSessionTexts(request),
    context.headers,
    context.chat?.chatId,
    { workspace: context.workspaceId, secret: context.deps.config.authSecret },
    {},
  );
  return runCompletion({
    context,
    spec: interactionsSpec,
    model: request.model,
    stream: request.stream ?? false,
    session,
    clientSession: explicitClientSessionId(context.headers, {}),
    attemptNonStreaming: async (provider, settle, generationId) => ({
      ok: true,
      value: await InteractionsNonStreamingCompletion(
        request,
        provider,
        settle,
        generationId,
        context.signal,
      ),
    }),
    attemptStreaming: async (provider, settle, generationId) => ({
      ok: true,
      value: await InteractionsStreamCompletion(
        request,
        provider,
        settle,
        generationId,
        context.signal,
      ),
    }),
  });
}
