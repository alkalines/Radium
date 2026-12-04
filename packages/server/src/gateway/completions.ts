import { estimateCompletionCost } from "contracts/gateway/usage";

import type { GatewayDeps, RoutedProvider } from "./connector";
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
import { RoutingError, routeWithFailover, type RoutingRequest } from "./routing/execute";
import {
  boundedMessage,
  gatewayErrorPayload,
  upstreamFailureFromError,
  type UpstreamFailure,
} from "./routing/failures";
import { routingPreferencesFromRequest } from "./routing/preferences";
import { clientSessionId, extractRoutingSession } from "./routing/session";
import { planRouting } from "./routing/state";
import { recordCompletion, servedQuote, type Generation } from "./usage";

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
 * authorization check. Telemetry capture (T10.1) hooks in around routing here.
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
 * upstream status.
 */
export async function createCompletion(
  request: ChatCompletions_RequestBody_Type,
  context: CompletionContext,
): Promise<Response> {
  const generationId = `gen-${crypto.randomUUID()}`;
  try {
    const [plan, session] = await Promise.all([
      planRouting(context.deps.db, {
        workspaceId: context.workspaceId,
        model: request.model,
        serviceTier: request.service_tier ?? undefined,
        inferenceMode: request.inference_mode,
        preferences: routingPreferencesFromRequest(request.provider),
      }),
      extractRoutingSession(request, context.headers, context.chat?.chatId, {
        workspace: context.workspaceId,
        secret: context.deps.env.BETTER_AUTH_SECRET,
      }),
    ]);
    const routing: RoutingRequest = { plan, session, signal: context.signal };

    if (request.stream) return await streamingCompletion(request, context, routing, generationId);

    const routed = await routeWithFailover(context.deps, routing, async (provider) => {
      try {
        const generation = await NonStreamingCompletion(
          request,
          provider,
          async (settled) => {
            await settle(request, context, provider, settled, {
              genId: generationId,
              canceled: () => false,
            });
          },
          context.signal,
          context.completionOptions,
        );
        return { ok: true as const, value: generation };
      } catch (error) {
        return { ok: false as const, failure: completionFailure(error, false) };
      }
    });

    const generation = routed.value;
    generation.id = generationId;
    generation.provider = routed.provider.info.slug;
    return Response.json(generation);
  } catch (error) {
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
): Promise<Response> {
  let providerGenerationId: string | undefined;
  let finishReason: string | undefined;
  let streamCanceled = false;

  const routed = await routeWithFailover(context.deps, routing, async (provider) => {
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
  });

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
        providerGenerationId ??= chunk.id;
        if (chunk.choices[0]?.finish_reason) finishReason = chunk.choices[0].finish_reason;
        chunk.id = generationId;
        chunk.provider = providerSlug;
        send(JSON.stringify(chunk));
      };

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
        }
      }
      if (!streamCanceled) controller.close();
    },
    async cancel(reason) {
      streamCanceled = true;
      await reader.cancel(reason);
    },
  });

  return new Response(body, { headers: SSE_HEADERS });
}

/** Notify the listener, then persist usage of the committed attempt. */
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
  },
) {
  const estimatedCost = estimateCompletionCost(
    generation.usage,
    servedQuote(provider.info, request.service_tier ?? undefined, generation),
    generation.cacheWriteTtlUnknown,
  ).estimatedCost;
  context.onGeneration?.({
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
  });

  await recordCompletion(context.deps.db, {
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
  if (error instanceof CompletionRequestError) {
    return { kind: "http", status: 400, message: boundedMessage(error.message), outputStarted };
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
