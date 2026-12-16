import {
  openAIProtocolErrorResponse,
  openAIStreamErrorFrame,
  runCompletion,
  type CompletionOptions,
  type PipelineCompletionContext,
  type ProtocolSpec,
} from "./pipeline";
import { NonStreamingCompletion, StreamCompletion } from "./openai/translator";
import type {
  ChatCompletions_NotStreaming_ResponseBody_Type,
  ChatCompletions_RequestBody_Type,
  ChatCompletions_Streaming_Chunk_Type,
} from "./openai/types";
import { routingOptions } from "./routing/extensions";
import { clientSessionId, extractRoutingSession } from "./routing/session";

export type { SettledGeneration } from "./pipeline";

/**
 * A Chat Completions request for a server-authorized workspace. `apiKeyId` attributes a direct
 * Gateway call; `chat` attributes a Chatroom turn (T6), whose caller derived the chat and user
 * from its own authorization check. `capture` asks the deps' capture sink (if any) to capture
 * this request.
 */
export type CompletionContext = PipelineCompletionContext & {
  /** Trusted in-process model call; never accepted from public request JSON. */
  completionOptions?: CompletionOptions;
};

/** Parse one streamed chunk; the translator's `[DONE]` marker is not a JSON chunk. */
function parseChunk(payload: string): ChatCompletions_Streaming_Chunk_Type | undefined {
  try {
    return JSON.parse(payload) as ChatCompletions_Streaming_Chunk_Type;
  } catch {
    return undefined;
  }
}

const chatCompletionsSpec: ProtocolSpec<ChatCompletions_NotStreaming_ResponseBody_Type> = {
  protocol: "chat-completions",
  errorResponse: openAIProtocolErrorResponse,
  captureResponse: (capture, body) => capture?.outputResponse(body),
  rewriteId: (body, generationId, providerSlug) => {
    body.id = generationId;
    body.provider = providerSlug;
  },
  captureChunk: (capture, payload, state) => {
    const chunk = parseChunk(payload);
    if (!chunk) return;
    // Capture reads the provider's own chunk, before its id and provider are rewritten.
    capture?.outputChunk(chunk);
    state.providerGenerationId ??= chunk.id;
    if (chunk.choices[0]?.finish_reason) state.finishReason = chunk.choices[0].finish_reason;
  },
  transformChunk: (payload, state) => {
    const chunk = parseChunk(payload);
    if (!chunk) return undefined;
    chunk.id = state.generationId;
    chunk.provider = state.providerSlug;
    return JSON.stringify(chunk);
  },
  streamErrorFrame: openAIStreamErrorFrame,
  endFrame: "data: [DONE]\n\n",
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
  const session = extractRoutingSession(request, context.headers, context.chat?.chatId, {
    workspace: context.workspaceId,
    secret: context.deps.config.authSecret,
  });

  return runCompletion({
    context: {
      deps: context.deps,
      workspaceId: context.workspaceId,
      apiKeyId: context.apiKeyId,
      chat: context.chat,
      headers: context.headers,
      onGeneration: context.onGeneration,
      signal: context.signal,
      capture: context.capture,
      rawBody: context.rawBody ?? request,
    },
    spec: chatCompletionsSpec,
    model: request.model,
    stream: request.stream ?? false,
    serviceTier: request.service_tier ?? undefined,
    inferenceMode: request.inference_mode,
    ...routingOptions(request),
    session,
    clientSession: clientSessionId(request, context.headers),
    attemptNonStreaming: async (provider, settle, _generationId, model) => ({
      ok: true,
      value: await NonStreamingCompletion(
        model === request.model ? request : { ...request, model },
        provider,
        settle,
        context.signal,
        context.completionOptions,
      ),
    }),
    attemptStreaming: async (provider, settle, _generationId, model) => ({
      ok: true,
      value: {
        stream: await StreamCompletion(
          model === request.model ? request : { ...request, model },
          provider,
          settle,
          context.signal,
          context.completionOptions,
        ),
      },
    }),
  });
}
