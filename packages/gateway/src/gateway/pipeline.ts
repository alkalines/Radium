import { estimateCompletionCost } from "contracts/gateway/usage";
import type { CompletionUsage } from "contracts/gateway/usage";
import {
  Output,
  jsonSchema,
  streamText,
  type ModelMessage,
  type ToolSet,
  wrapLanguageModel,
} from "ai";
import type { LanguageModelV4CallOptions, LanguageModelV4StreamPart } from "@ai-sdk/provider";

import type {
  CaptureContext,
  CaptureProtocol,
  CaptureResult,
  GatewayCaptureHandle,
  GatewayDeps,
} from "../deps";
import type { RoutedProvider } from "./connector";
import { GatewayRequestError } from "./routable";
import {
  type AttemptOutcome,
  RoutingError,
  routeWithFailover,
  type RoutingRequest,
} from "./routing/execute";
import {
  boundedMessage,
  gatewayErrorPayload,
  upstreamFailureFromError,
  type UpstreamFailure,
} from "./routing/failures";
import type { RoutingPreferences } from "./routing/preferences";
import type { RoutingSession } from "./routing/session";
import { inferenceModeTier } from "./routing/selection";
import { planRouting } from "./routing/state";
import { servedQuote, type Generation } from "./usage";

/**
 * An upstream error reported inside the AI SDK stream. `outputStarted` is true once content
 * was produced, which makes the request unsafe to retry on another provider.
 */
export class CompletionStreamError extends Error {
  constructor(
    readonly upstreamError: unknown,
    readonly outputStarted: boolean,
  ) {
    super(upstreamError instanceof Error ? upstreamError.message : String(upstreamError));
    this.name = "CompletionStreamError";
  }
}

/**
 * Invalid or unsupported request semantics; safe to return as HTTP 400. A `capability` error
 * depends on the chosen connector, so routing may try the next provider; without it the request
 * is invalid for every provider and routing stops.
 */
export class CompletionRequestError extends Error {
  readonly status = 400;
  constructor(
    message: string,
    readonly capability = false,
  ) {
    super(message);
    this.name = "CompletionRequestError";
  }
}

/** Trusted internal adapter hooks. Never populate these from an external HTTP request. */
export type CompletionOptions = {
  internalCall?: LanguageModelV4CallOptions;
  onModelStreamStart?: () => void;
  onModelStreamPart?: (part: LanguageModelV4StreamPart) => void;
};

/** Provider facts read from raw upstream chunks while a stream runs. */
export type RawFacts = { serviceTier?: string; cacheWrite1h?: number };

/** Called after a generation settles; timing values are milliseconds and callback failures are non-fatal. */
export type genCallbackType = (genCompletion: {
  genId?: string;
  usage: CompletionUsage;
  genTime: number;
  ttft: number;
  serviceTier?: string;
  reportedCost?: number;
  upstreamInferenceCost?: number;
  estimatedCost?: number;
  costSource?: "reported" | "estimated";
  provider?: string;
  model?: string;
  usageUnavailable?: boolean;
  cacheWriteTtlUnknown?: boolean;
}) => void | Promise<void>;

/** Tool choice in canonical (AI SDK) terms, built by each protocol translator. */
export type CanonicalToolChoice = "auto" | "none" | "required" | { type: "tool"; toolName: string };

/** Structured-output request in canonical terms (the Chat Completions `response_format` shape). */
export type CanonicalResponseFormat =
  | { type: "text" }
  | { type: "json_object" }
  | {
      type: "json_schema";
      json_schema: {
        name: string;
        description?: string;
        schema?: Record<string, unknown>;
        strict?: boolean;
      };
    };

/**
 * One protocol-neutral generation request: what every translator converts its wire format into
 * and what {@link createAISDKStream} consumes. Sampling/reasoning fields are `undefined` when
 * the client did not set them; `present` records which capability-checked settings were set at
 * all (including values the wire format allows to be `null`).
 */
export type CanonicalRequest = {
  messages: ModelMessage[];
  /** Builds the tool set; called at stream construction so capability errors surface there. */
  buildTools: () => ToolSet;
  toolChoice?: CanonicalToolChoice;
  maxOutputTokens?: number;
  stopSequences?: string[];
  temperature?: number;
  topP?: number;
  topK?: number;
  seed?: number;
  presencePenalty?: number;
  frequencyPenalty?: number;
  reasoning?: { effort?: string; enabled?: boolean; max_tokens?: number };
  /** Merged reasoning effort (`reasoning.effort` over the wire-level effort field). */
  reasoningEffort?: string;
  /** Raw requested service tier (`auto` means none); the pipeline canonicalizes it. */
  serviceTier?: string;
  user?: string;
  parallelToolCalls?: boolean;
  promptCacheKey?: string;
  responseFormat?: CanonicalResponseFormat;
  /** The request carries explicit cache directives (which connectors accept them varies). */
  explicitCaching?: boolean;
  present: {
    stop: boolean;
    topK: boolean;
    seed: boolean;
    presencePenalty: boolean;
    frequencyPenalty: boolean;
  };
  n?: number;
  /** First unsupported request key present, in the adapters' check order. */
  unsupportedKey?: string;
  /** The client asked for stored upstream responses. */
  storeRefused?: boolean;
  /** The client asked for stream obfuscation. */
  streamObfuscation?: boolean;
};

/** Result of the shared `streamText` construction, as settlement helpers consume it. */
export type AISDKStreamResult = ReturnType<typeof streamText>;

/** Hooks for {@link createAISDKStream} beyond the canonical request itself. */
export type AISDKStreamHooks = {
  onProviderCall?: () => void;
  options?: CompletionOptions;
  rawFacts?: RawFacts;
};

/**
 * Build the AI SDK `streamText` call for one routed attempt from a canonical request:
 * capability checks per connector, provider options (service tier, reasoning, speed), the
 * unsupported-setting warning guard, and raw-chunk fact capture. This is the one place that
 * interprets provider metadata on the way in; translators only encode parts on the way out.
 */
export function createAISDKStream(
  canonical: CanonicalRequest,
  provider: RoutedProvider,
  abortSignal: AbortSignal,
  hooks?: AISDKStreamHooks,
): AISDKStreamResult {
  const options = hooks?.options;
  const rawFacts = hooks?.rawFacts;
  const npm = provider.info.npm;
  // The custom local-AI provider delegates to OpenAI-compatible engines, so it shares
  // every capability limit keyed to that connector below.
  const compatibleLike = npm === "@ai-sdk/openai-compatible" || npm === "radium-local-ai";
  const modeBody = provider.info.inferenceMode?.provider_body;
  const requestedTier = canonical.serviceTier === "auto" ? undefined : canonical.serviceTier;
  const modeTier = inferenceModeTier(modeBody);
  const effectiveTier = requestedTier ?? modeTier;
  const tier = effectiveTier === "fast" ? "priority" : effectiveTier;
  const modeHeaders =
    !requestedTier || tier === modeTier ? provider.info.inferenceMode?.provider_headers : undefined;
  if (
    modeBody?.reasoning &&
    npm !== "@ai-sdk/openai" &&
    npm !== "@opencoredev/loginwithchatgpt-ai"
  ) {
    throw new CompletionRequestError(
      "This connector does not support the selected reasoning mode.",
      true,
    );
  }
  if (canonical.n && canonical.n !== 1) throw new CompletionRequestError("Only n=1 is supported.");
  if (canonical.unsupportedKey)
    throw new CompletionRequestError(`${canonical.unsupportedKey} is not supported.`);
  if (canonical.storeRefused)
    throw new CompletionRequestError("Stored upstream responses are not supported.");
  if (canonical.streamObfuscation)
    throw new CompletionRequestError("Stream obfuscation is not supported.");
  if (
    canonical.responseFormat?.type === "json_schema" &&
    canonical.responseFormat.json_schema.strict === false
  ) {
    throw new CompletionRequestError("Non-strict JSON schema output is not supported.");
  }
  if (canonical.responseFormat?.type === "json_schema" && compatibleLike) {
    throw new CompletionRequestError(
      "This compatible connector cannot guarantee JSON schema output.",
      true,
    );
  }
  if (
    npm !== "@openrouter/ai-sdk-provider" &&
    npm !== "@ai-sdk/anthropic" &&
    (canonical.reasoning?.enabled != null || canonical.reasoning?.max_tokens != null)
  ) {
    throw new CompletionRequestError(
      "This provider does not support reasoning enabled or max_tokens.",
      true,
    );
  }
  if (compatibleLike && canonical.reasoningEffort) {
    throw new CompletionRequestError(
      "Reasoning effort is not supported by this compatible connector.",
      true,
    );
  }
  if (
    npm !== "@openrouter/ai-sdk-provider" &&
    npm !== "@ai-sdk/anthropic" &&
    canonical.explicitCaching
  ) {
    throw new CompletionRequestError(
      "Explicit cache directives are not supported by this provider.",
      true,
    );
  }
  const responsesProvider = npm === "@ai-sdk/openai" || npm === "@opencoredev/loginwithchatgpt-ai";
  if (
    responsesProvider &&
    (canonical.present.stop ||
      canonical.present.topK ||
      canonical.present.seed ||
      canonical.present.presencePenalty ||
      canonical.present.frequencyPenalty)
  ) {
    throw new CompletionRequestError(
      "OpenAI Responses does not support stop, top_k, seed, or frequency/presence penalties.",
      true,
    );
  }
  if (
    npm === "@ai-sdk/anthropic" &&
    (canonical.present.seed ||
      canonical.present.presencePenalty ||
      canonical.present.frequencyPenalty)
  ) {
    throw new CompletionRequestError(
      "Anthropic does not support seed or frequency/presence penalties.",
      true,
    );
  }
  if (compatibleLike && canonical.present.topK)
    throw new CompletionRequestError("This compatible connector does not support top_k.", true);
  const settings = {
    parallelToolCalls: canonical.parallelToolCalls,
    reasoning: canonical.reasoningEffort || canonical.reasoning ? canonical.reasoning : undefined,
    user: canonical.user,
    ...(npm === "@openrouter/ai-sdk-provider" && tier ? { extraBody: { service_tier: tier } } : {}),
  };
  const baseModel = provider.connector(provider.info.modelId, settings);
  if (typeof baseModel === "string")
    throw new CompletionRequestError("A routed provider must supply a concrete model.", true);
  const requestedFeatures = new Set<string>();
  const explicitSettings = {
    stopSequences: canonical.stopSequences,
    topK: canonical.topK,
    topP: canonical.topP,
    temperature: canonical.temperature,
    seed: canonical.seed,
    presencePenalty: canonical.presencePenalty,
    frequencyPenalty: canonical.frequencyPenalty,
    serviceTier: tier,
    reasoningEffort: canonical.reasoningEffort,
    reasoningMode: modeBody?.reasoning?.mode,
    responseFormat:
      canonical.responseFormat?.type === "text" ? undefined : canonical.responseFormat,
  };
  for (const [name, value] of Object.entries(explicitSettings))
    if (value != null) requestedFeatures.add(name);
  for (const name of [
    "stopSequences",
    "topK",
    "topP",
    "temperature",
    "seed",
    "presencePenalty",
    "frequencyPenalty",
    "responseFormat",
  ] as const) {
    if (options?.internalCall?.[name] != null) requestedFeatures.add(name);
  }
  const model = wrapLanguageModel({
    model: baseModel,
    middleware: {
      specificationVersion: "v4",
      async transformParams({ params }) {
        if (!options?.internalCall) return params;
        const providerOptions = { ...options.internalCall.providerOptions };
        for (const [name, values] of Object.entries(params.providerOptions ?? {})) {
          providerOptions[name] = { ...providerOptions[name], ...values };
        }
        return {
          ...params,
          ...options.internalCall,
          abortSignal: params.abortSignal,
          headers: { ...options.internalCall.headers, ...params.headers },
          providerOptions,
        };
      },
      async wrapStream({ doStream }) {
        options?.onModelStreamStart?.();
        const result = await doStream();
        return {
          ...result,
          stream: result.stream.pipeThrough(
            new TransformStream({
              transform(part, controller) {
                if (part.type === "stream-start") {
                  const unsupported = part.warnings.find(
                    (warning) =>
                      warning.type === "unsupported" && requestedFeatures.has(warning.feature),
                  );
                  if (unsupported?.type === "unsupported")
                    throw new CompletionRequestError(
                      unsupported.details ??
                        `Unsupported provider setting: ${unsupported.feature}.`,
                      true,
                    );
                }
                options?.onModelStreamPart?.(part);
                if (
                  part.type === "raw" &&
                  rawFacts &&
                  part.rawValue &&
                  typeof part.rawValue === "object"
                ) {
                  const event = part.rawValue as Record<string, unknown>;
                  const message =
                    event.message && typeof event.message === "object"
                      ? (event.message as Record<string, unknown>)
                      : event.response && typeof event.response === "object"
                        ? (event.response as Record<string, unknown>)
                        : event;
                  const usage =
                    message.usage && typeof message.usage === "object"
                      ? (message.usage as Record<string, unknown>)
                      : {};
                  const tierValue = message.service_tier ?? usage.service_tier;
                  const speed = usage.speed;
                  if (npm === "@ai-sdk/anthropic") {
                    const creation = usage.cache_creation;
                    if (
                      creation &&
                      typeof creation === "object" &&
                      "ephemeral_1h_input_tokens" in creation &&
                      typeof creation.ephemeral_1h_input_tokens === "number"
                    )
                      rawFacts.cacheWrite1h = creation.ephemeral_1h_input_tokens;
                    if (speed === "fast") rawFacts.serviceTier = "priority";
                    else if (speed === "standard") rawFacts.serviceTier = "default";
                  } else if (typeof tierValue === "string") rawFacts.serviceTier = tierValue;
                }
                controller.enqueue(part);
              },
            }),
          ),
        };
      },
    },
  });
  const openaiOptions = {
    store: false,
    reasoningSummary: "auto",
    ...(modeBody?.reasoning ? { reasoningMode: modeBody.reasoning.mode } : {}),
    ...(tier ? { serviceTier: tier === "fast" ? "priority" : tier } : {}),
    ...(canonical.reasoningEffort ? { reasoningEffort: canonical.reasoningEffort } : {}),
    ...(canonical.promptCacheKey ? { promptCacheKey: canonical.promptCacheKey } : {}),
    ...(canonical.parallelToolCalls !== undefined
      ? { parallelToolCalls: canonical.parallelToolCalls }
      : {}),
  };
  if (
    tier &&
    npm === "@ai-sdk/anthropic" &&
    tier !== "default" &&
    tier !== "priority" &&
    tier !== "fast"
  )
    throw new CompletionRequestError(`Anthropic does not support service tier ${tier}.`, true);
  if (
    tier &&
    compatibleLike &&
    !provider.info.service_tiers?.some(
      (entry) => entry.id === tier || (tier === "priority" && entry.id === "fast"),
    )
  )
    throw new CompletionRequestError(
      "This compatible model does not advertise the requested service tier.",
      true,
    );
  return streamText({
    model,
    messages: canonical.messages,
    // Clients intentionally control their own system and developer messages through this
    // authenticated API endpoint.
    allowSystemInMessages: true,
    abortSignal,
    headers: modeHeaders,
    maxOutputTokens: canonical.maxOutputTokens,
    stopSequences: canonical.stopSequences,
    tools: canonical.buildTools(),
    toolChoice: canonical.toolChoice,
    maxRetries: 0,
    ...(canonical.responseFormat?.type === "json_schema"
      ? {
          output: Output.object({
            schema: jsonSchema(canonical.responseFormat.json_schema.schema ?? {}),
            name: canonical.responseFormat.json_schema.name,
            description: canonical.responseFormat.json_schema.description,
          }),
        }
      : canonical.responseFormat?.type === "json_object"
        ? { output: Output.json() }
        : {}),
    providerOptions:
      npm === "@ai-sdk/openai" || npm === "@opencoredev/loginwithchatgpt-ai"
        ? { openai: openaiOptions }
        : npm === "@ai-sdk/anthropic"
          ? {
              anthropic: {
                ...(tier ? { speed: tier === "default" ? "standard" : "fast" } : {}),
                ...(canonical.reasoning?.max_tokens
                  ? { thinking: { type: "enabled", budgetTokens: canonical.reasoning.max_tokens } }
                  : canonical.reasoning?.enabled === false
                    ? { thinking: { type: "disabled" } }
                    : canonical.reasoning?.enabled === true
                      ? { thinking: { type: "adaptive" } }
                      : {}),
                ...(canonical.reasoningEffort
                  ? {
                      effort:
                        canonical.reasoningEffort === "minimal" ? "low" : canonical.reasoningEffort,
                    }
                  : {}),
              },
            }
          : compatibleLike && tier
            ? {
                [provider.info.name.split(".")[0]?.trim() ?? provider.info.name]: {
                  service_tier: tier,
                },
              }
            : undefined,
    temperature: canonical.temperature,
    topP: canonical.topP,
    includeRawChunks: true,
    topK: canonical.topK,
    presencePenalty: canonical.presencePenalty,
    frequencyPenalty: canonical.frequencyPenalty,
    seed: canonical.seed,
    onLanguageModelCallStart: hooks?.onProviderCall,
  });
}

export const emptyGenerationUsage = {
  inputTokens: 0,
  inputTokenDetails: { cacheReadTokens: null, cacheWriteTokens: null },
  raw: undefined,
  outputTokens: 0,
  outputTokenDetails: { reasoningTokens: null },
};

/** Provider-metadata facts (served tier, reported cost) of a settled streamText result. */
export async function settlementMetadata(result: AISDKStreamResult) {
  const metadata = await Promise.resolve(result.providerMetadata).catch(() => undefined);
  const openai = metadata?.openai;
  const router = metadata?.openrouter;
  const usage = router?.usage;
  const routerUsage =
    usage && typeof usage === "object" && !Array.isArray(usage)
      ? (usage as Record<string, unknown>)
      : undefined;
  const costDetails = routerUsage?.costDetails;
  const costs =
    costDetails && typeof costDetails === "object" && !Array.isArray(costDetails)
      ? (costDetails as Record<string, unknown>)
      : undefined;
  return {
    ...(typeof openai?.serviceTier === "string" ? { serviceTier: openai.serviceTier } : {}),
    ...(typeof routerUsage?.cost === "number" ? { reportedCost: routerUsage.cost } : {}),
    ...(typeof costs?.upstreamInferenceCost === "number"
      ? { upstreamInferenceCost: costs.upstreamInferenceCost }
      : {}),
  };
}

/**
 * Cache-write TTL facts of a settled usage: the 1h share when the upstream reported it, else
 * when every explicit directive in the request was 1h. `ttls` are the request's cache-control
 * TTLs (default `5m`); `usage.raw` may carry the Anthropic `cache_creation` breakdown.
 */
export function cacheFactsFromTtls(
  ttls: ReadonlySet<string>,
  usage: { inputTokenDetails: { cacheWriteTokens?: number | null }; raw?: unknown },
  rawFacts: RawFacts,
) {
  const creation =
    usage.raw && typeof usage.raw === "object" && "cache_creation" in usage.raw
      ? usage.raw.cache_creation
      : undefined;
  const native1h =
    rawFacts.cacheWrite1h ??
    (creation &&
    typeof creation === "object" &&
    "ephemeral_1h_input_tokens" in creation &&
    typeof creation.ephemeral_1h_input_tokens === "number"
      ? creation.ephemeral_1h_input_tokens
      : undefined);
  const oneHour =
    native1h ??
    (ttls.size === 1 && ttls.has("1h")
      ? (usage.inputTokenDetails.cacheWriteTokens ?? undefined)
      : undefined);
  return {
    oneHour,
    unknown:
      native1h === undefined &&
      ttls.size > 1 &&
      (usage.inputTokenDetails.cacheWriteTokens ?? 0) > 0,
  };
}

/**
 * Idempotent settlement of one attempt's `streamText` result: converts the SDK usage, timing
 * marks and raw facts into the generation callback the pipeline settles with. An attempt that
 * failed before any output settles nothing (routing retries it elsewhere); callback failures
 * are swallowed so they never fail the model response.
 */
export class GenerationSettlement {
  private firstTokenAt: number | undefined;
  private lastTokenAt: number | undefined;
  private streamError: unknown;
  private promise: Promise<void> | undefined;

  constructor(
    private readonly args: {
      result: AISDKStreamResult;
      rawFacts: RawFacts;
      cacheTtls: ReadonlySet<string>;
      providerDispatched: () => boolean;
      genId: () => string | undefined;
      onSettled: genCallbackType;
      startedAt: number;
    },
  ) {}

  /** Mark generated output (first call fixes TTFT; every call moves the generation end). */
  markOutput() {
    const now = Date.now();
    this.firstTokenAt ??= now;
    this.lastTokenAt = now;
  }

  /** Remember the first stream error; settlement treats pre-output errors as retryable. */
  markError(error: unknown) {
    this.streamError ??= error;
  }

  get hasOutput() {
    return this.firstTokenAt !== undefined;
  }

  get errored() {
    return this.streamError !== undefined;
  }

  /** The first stream error marked, for encoders that rethrow it wrapped. */
  get error(): unknown {
    return this.streamError;
  }

  /** Settle once (cancellation and generator finalization share the promise). */
  settle(): Promise<void> {
    this.promise ??= this.settleOnce();
    return this.promise;
  }

  private async settleOnce() {
    const { result, rawFacts, cacheTtls, providerDispatched, genId, onSettled, startedAt } =
      this.args;
    // An attempt that failed before any output is retried elsewhere; record only the winner.
    if (this.streamError !== undefined && this.firstTokenAt === undefined) return;
    let usageUnavailable = false;
    const usage = await Promise.resolve(result.usage).catch(() => {
      // Some adapters reject usage after dispatch; retain the zero-usage fallback only then.
      if (!providerDispatched()) return;
      usageUnavailable = true;
      return emptyGenerationUsage;
    });
    if (!usage) return;
    const cacheFacts = cacheFactsFromTtls(cacheTtls, usage, rawFacts);

    try {
      await onSettled({
        genId: genId(),
        ...(!usageUnavailable ? await settlementMetadata(result) : {}),
        ...(rawFacts.serviceTier ? { serviceTier: rawFacts.serviceTier } : {}),
        usageUnavailable,
        cacheWriteTtlUnknown: cacheFacts.unknown,
        usage: {
          completion_tokens: usage.outputTokens || 0,
          completion_tokens_details: {
            reasoning_tokens: usage.outputTokenDetails.reasoningTokens ?? null,
          },
          prompt_tokens: usage.inputTokens || 0,
          prompt_tokens_details: {
            cached_tokens: usage.inputTokenDetails.cacheReadTokens ?? null,
            written_cache_tokens: usage.inputTokenDetails.cacheWriteTokens ?? null,
            ...(cacheFacts.oneHour !== undefined
              ? { written_cache_tokens_1h: cacheFacts.oneHour }
              : {}),
          },
        },
        genTime:
          this.firstTokenAt !== undefined && this.lastTokenAt !== undefined
            ? this.lastTokenAt - this.firstTokenAt
            : 0,
        ttft: this.firstTokenAt !== undefined ? this.firstTokenAt - startedAt : 0,
      });
    } catch {
      // A generation callback failure must not fail the model response.
    }
  }
}

/** A settled generation with its cost estimate, as completion listeners receive it. */
export type SettledGeneration = Generation & {
  estimatedCost?: number;
  costSource?: "reported" | "estimated";
  provider?: string;
  model?: string;
};

/**
 * Server-authorized context of one protocol completion. `apiKeyId` attributes a direct Gateway
 * call; `chat` attributes a Chatroom turn, whose caller derived the chat and user from its own
 * authorization check. `capture` asks the deps' capture sink (if any) to capture this request.
 */
export type PipelineCompletionContext = {
  deps: GatewayDeps;
  workspaceId: string;
  apiKeyId?: string;
  chat?: { chatId: string; userId: string };
  /** Client request headers, used only to derive the session-affinity key and client session. */
  headers?: Headers;
  onGeneration?: (generation: SettledGeneration) => void;
  signal?: AbortSignal | null;
  /** Set when the workspace and key capture this request. */
  capture?: CaptureContext;
  /** The request JSON as received (capture keeps fields the zod parse drops); else the request. */
  rawBody?: unknown;
};

/** One translator stream: wire payloads plus the assembled response for opaque capture. */
export type TranslatorStream = {
  stream: ReadableStream<string>;
  /** Complete wire response; captured (new surfaces) once the stream ends successfully. */
  finalPayload?: () => unknown;
};

/** State the framing loop shares with the settle wrapper and the per-payload hooks. */
export type StreamFrameState = {
  generationId: string;
  providerSlug: string;
  providerGenerationId?: string;
  finishReason?: string;
};

/**
 * How one wire format plugs into {@link runCompletion}: its capture protocol, error envelopes,
 * id rewriting and SSE framing. Payloads are `string`s (Chat Completions JSON chunks for the
 * OpenAI surface, fully framed SSE text for the others).
 */
export type ProtocolSpec<T> = {
  protocol: CaptureProtocol;
  /** Map a handled configuration/routing error to a wire response; `undefined` rethrows. */
  errorResponse(error: unknown): Response | undefined;
  /** Capture one complete non-streaming response (before its id is rewritten). */
  captureResponse?(capture: GatewayCaptureHandle | undefined, body: T): void;
  /** Rewrite the response id (and provider, where the format carries one) for the client. */
  rewriteId?(body: T, generationId: string, providerSlug: string): void;
  /** Observe one streamed payload before transformation (Chat Completions chunk capture). */
  captureChunk?(
    capture: GatewayCaptureHandle | undefined,
    payload: string,
    state: StreamFrameState,
  ): void;
  /** Transform one payload for the client; `undefined` drops it (e.g. the `[DONE]` marker). */
  transformChunk?(payload: string, state: StreamFrameState): string | undefined;
  /** Frame one transformed payload; defaults to an OpenAI-style `data:` line. */
  frame?(payload: string): string;
  /** Framed error event for a failure after output started (never retried). */
  streamErrorFrame(failure: UpstreamFailure, providerSlug: string): string;
  /** Framed terminator sent after a successful stream (Chat Completions' `[DONE]`). */
  endFrame?: string;
  /** Capture the assembled response of a successful stream (non-Chat-Completions surfaces). */
  captureFinal?(capture: GatewayCaptureHandle | undefined, stream: TranslatorStream): void;
};

/** Arguments of {@link runCompletion}: the shared context plus one surface's attempts. */
export type RunCompletionArgs<T> = {
  context: PipelineCompletionContext;
  spec: ProtocolSpec<T>;
  model: string;
  stream: boolean;
  serviceTier?: string;
  inferenceMode?: string;
  preferences?: RoutingPreferences;
  session: Promise<RoutingSession | undefined>;
  /** The client's own session id for direct calls (never for Chatroom turns). */
  clientSession?: string;
  attemptNonStreaming?: (
    provider: RoutedProvider,
    settle: (generation: Generation) => Promise<void>,
    generationId: string,
  ) => Promise<AttemptOutcome<T>>;
  attemptStreaming?: (
    provider: RoutedProvider,
    settle: (generation: Generation) => Promise<void>,
    generationId: string,
  ) => Promise<AttemptOutcome<TranslatorStream>>;
};

const SSE_HEADERS = {
  Connection: "keep-alive",
  "Content-Encoding": "none",
  "Cache-Control": "no-cache, no-transform",
  "Content-Type": "text/event-stream; charset=utf-8",
};

/**
 * Route one completion and produce the wire response: capture begins before routing and
 * finishes on every exit path, attempts fail over until the first payload commits, and the
 * committed attempt settles exactly one usage row. Streaming attempts commit on the provider's
 * first payload, so earlier failures fail over and later ones reach the client as the format's
 * error event — never a retry after emitted output.
 */
export async function runCompletion<T>(args: RunCompletionArgs<T>): Promise<Response> {
  const { context, spec } = args;
  const generationId = `gen-${crypto.randomUUID()}`;
  const capture =
    context.capture && context.deps.capture
      ? context.deps.capture({
          workspaceId: context.workspaceId,
          apiKeyId: context.apiKeyId,
          chat: context.chat,
          capture: context.capture,
          protocol: spec.protocol,
          // The response id the client sees, so a captured request can be matched to it.
          requestId: generationId,
          rawBody: context.rawBody ?? {},
          headers: context.headers,
          session: args.session.catch(() => undefined),
          model: args.model,
          requestedServiceTier: args.serviceTier,
          stream: args.stream,
          startedAt: Date.now(),
        })
      : undefined;

  try {
    const [plan, routingSession] = await Promise.all([
      planRouting(context.deps.store.db, {
        workspaceId: context.workspaceId,
        model: args.model,
        serviceTier: args.serviceTier,
        inferenceMode: args.inferenceMode,
        preferences: args.preferences ?? { allowFallbacks: true },
      }),
      args.session,
    ]);
    const routing: RoutingRequest = { plan, session: routingSession, signal: context.signal };

    if (args.stream) {
      return await streamingCompletion(args, routing, generationId, capture);
    }

    const attempt = args.attemptNonStreaming;
    if (!attempt) throw new Error("runCompletion requires a non-streaming attempt.");
    const routed = await routeWithFailover(
      context.deps,
      routing,
      withAttemptRecording(capture, context.signal, async (provider) => {
        try {
          const value = await attempt(
            provider,
            (settled) =>
              settleGeneration(args, provider, settled, {
                genId: generationId,
                canceled: false,
                capture,
              }),
            generationId,
          );
          return value.ok ? { ok: true as const, value: value.value } : value;
        } catch (error) {
          return { ok: false as const, failure: completionFailure(error, false) };
        }
      }),
    );

    spec.captureResponse?.(capture, routed.value);
    spec.rewriteId?.(routed.value, generationId, routed.provider.info.slug);
    await capture?.finish({ status: "ok" });
    return Response.json(routed.value);
  } catch (error) {
    await capture?.finish(captureFailure(error, context.signal));
    const response = spec.errorResponse(error);
    if (response) return response;
    throw error;
  }
}

async function streamingCompletion<T>(
  args: RunCompletionArgs<T>,
  routing: RoutingRequest,
  generationId: string,
  capture: GatewayCaptureHandle | undefined,
): Promise<Response> {
  const { context, spec } = args;
  const attempt = args.attemptStreaming;
  if (!attempt) throw new Error("runCompletion requires a streaming attempt.");
  const frameState: StreamFrameState = { generationId, providerSlug: "" };
  let streamCanceled = false;

  const routed = await routeWithFailover(
    context.deps,
    routing,
    withAttemptRecording(capture, context.signal, async (provider) => {
      // Only the committed attempt may record usage; failed attempts are retried elsewhere.
      let committed = false;
      frameState.providerSlug = provider.info.slug;
      try {
        const outcome = await attempt(
          provider,
          async (settled) => {
            if (!committed) return;
            // The listener may synchronously cancel the stream; read its state afterwards.
            await settleGeneration(args, provider, settled, {
              genId: generationId,
              providerGenId: frameState.providerGenerationId,
              finishReason: frameState.finishReason,
              canceled: streamCanceled,
              capture,
            });
          },
          generationId,
        );
        if (!outcome.ok) return outcome;
        const reader = outcome.value.stream.getReader();
        const first = await reader.read();
        if (first.done) {
          const failure: UpstreamFailure = {
            kind: "empty_stream",
            message: "Upstream returned an empty stream.",
            outputStarted: false,
          };
          return { ok: false as const, failure };
        }
        committed = true;
        return { ok: true as const, value: { ...outcome.value, reader, first: first.value } };
      } catch (error) {
        return { ok: false as const, failure: completionFailure(error, false) };
      }
    }),
  );

  const translatorStream = routed.value;
  const { reader, first } = translatorStream;
  const providerSlug = routed.provider.info.slug;
  frameState.providerSlug = providerSlug;
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (text: string) => controller.enqueue(encoder.encode(text));
      const forward = (providerPayload: string) => {
        spec.captureChunk?.(capture, providerPayload, frameState);
        const transformed = spec.transformChunk
          ? spec.transformChunk(providerPayload, frameState)
          : providerPayload;
        if (transformed === undefined) return;
        send(spec.frame ? spec.frame(transformed) : `data: ${transformed}\n\n`);
      };

      let result: CaptureResult = { status: "ok" };
      try {
        forward(first);
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          forward(next.value);
        }
        if (spec.endFrame) send(spec.endFrame);
      } catch (error) {
        if (!streamCanceled) {
          // Output already reached the client, so the failure is reported, never retried.
          const failure = completionFailure(error, true);
          await routed.reportLateFailure(failure);
          send(spec.streamErrorFrame(failure, providerSlug));
          result =
            failure.kind === "aborted" || context.signal?.aborted
              ? { status: "aborted", canceled: true }
              : { status: "error", error: { message: failure.message, status: failure.status } };
        }
      }
      // A canceled stream is finished by `cancel`, after the translator settled usage.
      if (streamCanceled) return;
      spec.captureFinal?.(capture, translatorStream);
      await capture?.finish(result);
      controller.close();
    },
    async cancel(reason) {
      streamCanceled = true;
      await reader.cancel(reason);
      await capture?.finish({ status: "aborted", canceled: true });
    },
  });

  return new Response(body, { headers: SSE_HEADERS });
}

/**
 * Record each routing attempt on the capture, in dispatch order. A streaming attempt succeeds
 * once its first payload arrives, so its duration is the time to first payload.
 */
function withAttemptRecording<T>(
  capture: GatewayCaptureHandle | undefined,
  signal: AbortSignal | null | undefined,
  attempt: (provider: RoutedProvider) => Promise<AttemptOutcome<T>>,
) {
  if (!capture) return attempt;
  return async (provider: RoutedProvider) => {
    const startedAt = Date.now();
    const outcome = await attempt(provider);
    const base = {
      provider: provider.info.slug,
      credential: provider.info.credential.id,
      providerModel: provider.info.modelId,
      startedAt,
      durationMs: Date.now() - startedAt,
    };
    if (outcome.ok) {
      capture.attempt({ ...base, outcome: "ok" });
    } else {
      const { failure } = outcome;
      capture.attempt({
        ...base,
        outcome: failure.kind === "aborted" || signal?.aborted ? "aborted" : "error",
        status: failure.status,
        errorKind: failure.kind,
        message: boundedMessage(failure.message),
      });
    }
    return outcome;
  };
}

/** Capture result of a request that failed before any response was committed. */
function captureFailure(error: unknown, signal: AbortSignal | null | undefined): CaptureResult {
  if (error instanceof RoutingError || error instanceof GatewayRequestError) {
    return {
      status: "error",
      error: { message: boundedMessage(error.message), status: error.status },
    };
  }
  if (signal?.aborted) return { status: "aborted", canceled: true };
  return {
    status: "error",
    error: { message: boundedMessage(error instanceof Error ? error.message : String(error)) },
  };
}

/** Notify the listener and the capture, then persist usage of the committed attempt. */
async function settleGeneration<T>(
  args: RunCompletionArgs<T>,
  provider: RoutedProvider,
  generation: Generation,
  details: {
    genId: string;
    providerGenId?: string;
    finishReason?: string;
    canceled: boolean;
    capture: GatewayCaptureHandle | undefined;
  },
) {
  const { context } = args;
  const estimatedCost = estimateCompletionCost(
    generation.usage,
    servedQuote(provider.info, args.serviceTier, generation),
    generation.cacheWriteTtlUnknown,
  ).estimatedCost;
  let costSource: SettledGeneration["costSource"];
  if (generation.reportedCost !== undefined) costSource = "reported";
  else if (estimatedCost !== undefined) costSource = "estimated";
  const settled: SettledGeneration = {
    ...generation,
    estimatedCost,
    provider: provider.info.slug,
    model: args.model,
    costSource,
  };
  details.capture?.recordGeneration(settled);
  context.onGeneration?.(settled);

  await context.deps.store.recordCompletion({
    workspaceId: context.workspaceId,
    apiKeyId: context.apiKeyId,
    chat: context.chat,
    // Direct calls keep the client's session id so Activity can join an agent's calls.
    clientSession: context.chat ? undefined : args.clientSession,
    model: args.model,
    target: provider.info,
    requestedServiceTier: args.serviceTier,
    stream: args.stream,
    canceled: details.canceled,
    genId: details.genId,
    providerGenId: generation.genId || details.providerGenId || details.genId,
    finishReason: details.finishReason || "stop",
    generation,
  });
}

/**
 * Rethrow a stream iteration failure as the error routing understands: request errors and
 * already-wrapped stream errors pass through, everything else becomes a stream error whose
 * `outputStarted` says whether retrying elsewhere is still safe.
 */
export function throwStreamError(error: unknown, outputStarted: boolean): never {
  if (error instanceof CompletionRequestError || error instanceof CompletionStreamError) {
    throw error;
  }
  throw new CompletionStreamError(error, outputStarted);
}

/** Unwrap translator stream errors so routing sees the upstream status and headers. */
export function completionFailure(error: unknown, outputStarted: boolean): UpstreamFailure {
  let requestError: CompletionRequestError | undefined;
  let started = outputStarted;
  if (error instanceof CompletionRequestError) {
    requestError = error;
  } else if (error instanceof CompletionStreamError) {
    // A stream-start capability warning arrives wrapped as a stream error; keep its flag
    // here so routing still fails over, while `outputStarted` still stops a committed stream.
    started = outputStarted || error.outputStarted;
    if (error.upstreamError instanceof CompletionRequestError) {
      requestError = error.upstreamError;
    }
  }
  if (requestError) {
    return {
      kind: "http",
      status: 400,
      message: boundedMessage(requestError.message),
      outputStarted: started,
      ...(requestError.capability ? { capability: true } : {}),
    };
  }
  if (error instanceof CompletionStreamError) {
    return upstreamFailureFromError(error.upstreamError, outputStarted || error.outputStarted);
  }
  return upstreamFailureFromError(error, outputStarted);
}

/** OpenAI-style error body with the last upstream status; cooling exhaustion adds Retry-After. */
/** The OpenAI error envelope shared by Chat Completions and Responses configuration errors. */
export function openAIProtocolErrorResponse(error: unknown): Response | undefined {
  if (error instanceof GatewayRequestError) {
    return Response.json(
      { error: { message: error.message, code: error.status, status: error.status } },
      { status: error.status },
    );
  }
  if (error instanceof RoutingError) {
    const headers = new Headers();
    if (error.retryAfterMs !== undefined) {
      headers.set("Retry-After", String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))));
    }
    return Response.json(
      {
        error: {
          message: error.message,
          code: error.upstreamCode ?? error.status,
          status: error.status,
          ...(error.upstreamType ? { type: error.upstreamType } : {}),
          ...(error.provider ? { provider: error.provider } : {}),
        },
      },
      { status: error.status, headers },
    );
  }
  return undefined;
}

/** Framed OpenAI-style SSE error payload, as Chat Completions and Responses stream it. */
export function openAIStreamErrorFrame(failure: UpstreamFailure, providerSlug: string): string {
  return `data: ${JSON.stringify({ error: gatewayErrorPayload(failure, providerSlug) })}\n\n`;
}
