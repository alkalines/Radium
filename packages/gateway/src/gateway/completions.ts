import { estimateCompletionCost } from "contracts/gateway/usage";

import type { CaptureContext, CaptureResult, GatewayCaptureHandle, GatewayDeps } from "../deps";
import type { RoutedProvider } from "./connector";
import {
  CompletionRequestError,
  CompletionStreamError,
  NonStreamingCompletion,
  StreamCompletion,
  type CompletionOptions,
} from "./openai/translator";
import type {
  ChatCompletions_RequestBody_Type,
  ChatCompletions_Streaming_Chunk_Type,
} from "./openai/types";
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
import { routingPreferencesFromRequest } from "./routing/preferences";
import { clientSessionId, extractRoutingSession } from "./routing/session";
import { planRouting } from "./routing/state";
import { servedQuote, type Generation } from "./usage";

/** A settled generation with its cost estimate, as completion listeners receive it. */
export type SettledGeneration = Generation & {
  estimatedCost?: number;
  costSource?: "reported" | "estimated";
  provider?: string;
  model?: string;
};

/**
 * A completion for a server-authorized workspace. `apiKeyId` attributes a direct Gateway call;
 * `chat` attributes a Chatroom turn (T6), whose caller derived the chat and user from its own
 * authorization check. `capture` asks the deps' capture sink (if any) to capture this request.
 */
export type CompletionContext = {
  deps: GatewayDeps;
  workspaceId: string;
  apiKeyId?: string;
  chat?: { chatId: string; userId: string };
  /** Client request headers, used only to derive the session-affinity key and client session. */
  headers?: Headers;
  onGeneration?: (generation: SettledGeneration) => void;
  signal?: AbortSignal | null;
  /** Trusted in-process model call; never accepted from public request JSON. */
  completionOptions?: CompletionOptions;
  /** Set when the workspace and key capture this request. */
  capture?: CaptureContext;
  /** The request JSON as received (capture keeps fields the zod parse drops); else `request`. */
  rawBody?: unknown;
};

const SSE_HEADERS = {
  Connection: "keep-alive",
  "Content-Encoding": "none",
  "Cache-Control": "no-cache, no-transform",
  "Content-Type": "text/event-stream; charset=utf-8",
};

/**
 * Route the request and produce the OpenAI-compatible response. Streaming attempts commit on the
 * provider's first payload, so earlier failures fail over and later ones reach the client as an
 * SSE error event. Configuration errors answer their status; routing exhaustion maps to the last
 * upstream status. Telemetry capture starts before routing and finishes on every exit path.
 */
export async function createCompletion(
  request: ChatCompletions_RequestBody_Type,
  context: CompletionContext,
): Promise<Response> {
  const generationId = `gen-${crypto.randomUUID()}`;
  const session = extractRoutingSession(request, context.headers, context.chat?.chatId, {
    workspace: context.workspaceId,
    secret: context.deps.config.authSecret,
  });
  const capture =
    context.capture && context.deps.capture
      ? context.deps.capture({
          workspaceId: context.workspaceId,
          apiKeyId: context.apiKeyId,
          chat: context.chat,
          capture: context.capture,
          // The response id the client sees, so a captured request can be matched to it.
          requestId: generationId,
          rawBody: context.rawBody ?? request,
          headers: context.headers,
          session: session.catch(() => undefined),
          model: request.model,
          requestedServiceTier: request.service_tier ?? undefined,
          stream: request.stream ?? false,
          startedAt: Date.now(),
        })
      : undefined;

  try {
    const [plan, routingSession] = await Promise.all([
      planRouting(context.deps.store.db, {
        workspaceId: context.workspaceId,
        model: request.model,
        serviceTier: request.service_tier ?? undefined,
        inferenceMode: request.inference_mode,
        preferences: routingPreferencesFromRequest(request.provider),
      }),
      session,
    ]);
    const routing: RoutingRequest = { plan, session: routingSession, signal: context.signal };

    if (request.stream) {
      return await streamingCompletion(request, context, routing, generationId, capture);
    }

    const routed = await routeWithFailover(
      context.deps,
      routing,
      withAttemptRecording(capture, context.signal, async (provider) => {
        try {
          const generation = await NonStreamingCompletion(
            request,
            provider,
            async (settled) => {
              await settle(request, context, provider, settled, {
                genId: generationId,
                canceled: () => false,
                capture,
              });
            },
            context.signal,
            context.completionOptions,
          );
          return { ok: true as const, value: generation };
        } catch (error) {
          return { ok: false as const, failure: completionFailure(error, false) };
        }
      }),
    );

    const generation = routed.value;
    capture?.outputResponse(generation);
    generation.id = generationId;
    generation.provider = routed.provider.info.slug;
    await capture?.finish({ status: "ok" });
    return Response.json(generation);
  } catch (error) {
    await capture?.finish(captureFailure(error, context.signal));
    if (error instanceof GatewayRequestError) {
      return Response.json(
        { error: { message: error.message, code: error.status, status: error.status } },
        { status: error.status },
      );
    }
    if (error instanceof RoutingError) return routingErrorResponse(error);
    throw error;
  }
}

async function streamingCompletion(
  request: ChatCompletions_RequestBody_Type,
  context: CompletionContext,
  routing: RoutingRequest,
  generationId: string,
  capture: GatewayCaptureHandle | undefined,
): Promise<Response> {
  let providerGenerationId: string | undefined;
  let finishReason: string | undefined;
  let streamCanceled = false;

  const routed = await routeWithFailover(
    context.deps,
    routing,
    withAttemptRecording(capture, context.signal, async (provider) => {
      // Only the committed attempt may record usage; failed attempts are retried elsewhere.
      let committed = false;
      try {
        const stream = await StreamCompletion(
          request,
          provider,
          async (settled) => {
            if (!committed) return;
            // The listener may synchronously cancel the stream; read its state afterwards.
            await settle(request, context, provider, settled, {
              genId: generationId,
              providerGenId: providerGenerationId,
              finishReason,
              canceled: () => streamCanceled,
              capture,
            });
          },
          context.signal,
          context.completionOptions,
        );
        const reader = stream.getReader();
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
        return { ok: true as const, value: { reader, first: first.value } };
      } catch (error) {
        return { ok: false as const, failure: completionFailure(error, false) };
      }
    }),
  );

  const { reader, first } = routed.value;
  const providerSlug = routed.provider.info.slug;
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (text: string) => controller.enqueue(encoder.encode(`data: ${text}\n\n`));
      const forward = (providerChunk: unknown) => {
        if (typeof providerChunk !== "string") return;
        let chunk: ChatCompletions_Streaming_Chunk_Type;
        try {
          chunk = JSON.parse(providerChunk) as ChatCompletions_Streaming_Chunk_Type;
        } catch {
          // The translator's [DONE] marker is not a JSON chunk; the SSE sentinel is sent below.
          return;
        }
        // Capture reads the provider's own chunk, before its id and provider are rewritten.
        capture?.outputChunk(chunk);
        providerGenerationId ??= chunk.id;
        if (chunk.choices[0]?.finish_reason) finishReason = chunk.choices[0].finish_reason;
        chunk.id = generationId;
        chunk.provider = providerSlug;
        send(JSON.stringify(chunk));
      };

      let result: CaptureResult = { status: "ok" };
      try {
        forward(first);
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          forward(next.value);
        }
        send("[DONE]");
      } catch (error) {
        if (!streamCanceled) {
          // Output already reached the client, so the failure is reported, never retried.
          const failure = completionFailure(error, true);
          await routed.reportLateFailure(failure);
          send(JSON.stringify({ error: gatewayErrorPayload(failure, providerSlug) }));
          result =
            failure.kind === "aborted" || context.signal?.aborted
              ? { status: "aborted", canceled: true }
              : { status: "error", error: { message: failure.message, status: failure.status } };
        }
      }
      // A canceled stream is finished by `cancel`, after the translator settled usage.
      if (streamCanceled) return;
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
async function settle(
  request: ChatCompletions_RequestBody_Type,
  context: CompletionContext,
  provider: RoutedProvider,
  generation: Generation,
  details: {
    genId: string;
    providerGenId?: string;
    finishReason?: string;
    /** Read after the listener ran: it may cancel the stream synchronously. */
    canceled: () => boolean;
    capture: GatewayCaptureHandle | undefined;
  },
) {
  const estimatedCost = estimateCompletionCost(
    generation.usage,
    servedQuote(provider.info, request.service_tier ?? undefined, generation),
    generation.cacheWriteTtlUnknown,
  ).estimatedCost;
  const settled: SettledGeneration = {
    ...generation,
    estimatedCost,
    provider: provider.info.slug,
    model: request.model,
    costSource:
      generation.reportedCost !== undefined
        ? "reported"
        : estimatedCost !== undefined
          ? "estimated"
          : undefined,
  };
  details.capture?.recordGeneration(settled);
  context.onGeneration?.(settled);

  await context.deps.store.recordCompletion({
    workspaceId: context.workspaceId,
    apiKeyId: context.apiKeyId,
    chat: context.chat,
    // Direct calls keep the client's session id so Activity can join an agent's calls.
    clientSession: context.chat ? undefined : clientSessionId(request, context.headers),
    model: request.model,
    target: provider.info,
    requestedServiceTier: request.service_tier ?? undefined,
    stream: request.stream ?? false,
    canceled: details.canceled(),
    genId: details.genId,
    providerGenId: generation.genId || details.providerGenId || details.genId,
    finishReason: details.finishReason || "stop",
    generation,
  });
}

/** Unwrap translator stream errors so routing sees the upstream status and headers. */
function completionFailure(error: unknown, outputStarted: boolean): UpstreamFailure {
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
function routingErrorResponse(error: RoutingError) {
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
