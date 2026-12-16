import { embedMany } from "ai";
import type { JSONValue } from "@ai-sdk/provider";

import type { RoutedProvider } from "./connector";
import type { Embeddings_RequestBody_Type, Embeddings_Response_Type } from "./embeddings/types";
import {
  EMBEDDINGS_MAX_DIMENSIONS,
  EMBEDDINGS_MAX_INPUTS,
  EMBEDDINGS_MAX_TOTAL_INPUT_CHARS,
} from "./embeddings/types";
import {
  CompletionRequestError,
  openAIProtocolErrorResponse,
  openAIStreamErrorFrame,
  runCompletion,
  type PipelineCompletionContext,
  type ProtocolSpec,
} from "./pipeline";
import type { Generation } from "./usage";

/** Server-authorized context of one embeddings call (see {@link PipelineCompletionContext}). */
export type EmbeddingContext = PipelineCompletionContext;

const embeddingsSpec: ProtocolSpec<Embeddings_Response_Type> = {
  protocol: "openai-embeddings",
  errorResponse: openAIProtocolErrorResponse,
  // Capture stores the complete served vectors as one opaque payload, before any rewrite.
  captureResponse: (capture, body) => capture?.outputPayload(body),
  streamErrorFrame: openAIStreamErrorFrame,
};

/** `user` forwarding where the connector's embedding options accept it (OpenAI, compatible). */
function embeddingProviderOptions(
  user: string | undefined,
  provider: RoutedProvider,
): Record<string, Record<string, JSONValue>> | undefined {
  if (!user) return undefined;
  switch (provider.info.npm) {
    case "@ai-sdk/openai":
      return { openai: { user } };
    case "@ai-sdk/openai-compatible":
    case "radium-local-ai": {
      const key = provider.info.name.split(".")[0]?.trim() ?? provider.info.name;
      return { [key]: { user } };
    }
    default:
      return undefined;
  }
}

/** OpenAI base64 vectors are little-endian float32 sequences. */
function encodeBase64Vector(vector: readonly number[]): string {
  const bytes = Buffer.alloc(vector.length * 4);
  vector.forEach((value, index) => bytes.writeFloatLE(value, index * 4));
  return bytes.toString("base64");
}

/**
 * Embed every input against one routed provider and settle the committed attempt: vectors are
 * all-or-nothing per attempt, a requested `dimensions` the provider cannot honor (unsupported
 * warning or wrong-size vectors) is a capability failure eligible for failover, and the settle
 * callback records the input-token usage the pipeline persists as one `embedding`-kind row.
 */
export async function runEmbeddingAttempt(
  request: Embeddings_RequestBody_Type,
  provider: RoutedProvider,
  settle: (generation: Generation) => Promise<void>,
  signal?: AbortSignal | null,
): Promise<Embeddings_Response_Type> {
  const values = Array.isArray(request.input) ? request.input : [request.input];
  const totalChars = values.reduce((sum, value) => sum + value.length, 0);
  if (totalChars > EMBEDDINGS_MAX_TOTAL_INPUT_CHARS || values.length > EMBEDDINGS_MAX_INPUTS) {
    throw new CompletionRequestError("Embedding inputs exceed the maximum total characters.");
  }
  if (request.dimensions !== undefined && request.dimensions > EMBEDDINGS_MAX_DIMENSIONS) {
    throw new CompletionRequestError(
      `Embedding dimensions exceed the maximum of ${EMBEDDINGS_MAX_DIMENSIONS}.`,
    );
  }
  const startedAt = Date.now();
  // Capability refusals (Anthropic, ChatGPT subscriptions) throw here and fail over.
  const embeddingModel = provider.embeddingModel(provider.info.modelId);
  const result = await embedMany({
    model: embeddingModel,
    values,
    dimensions: request.dimensions,
    abortSignal: signal ?? undefined,
    maxRetries: 0,
    providerOptions: embeddingProviderOptions(request.user, provider),
  });
  if (request.dimensions !== undefined) {
    const dimensionsUnsupported = result.warnings.some(
      (warning) => warning.type === "unsupported" && warning.feature === "dimensions",
    );
    const wrongSize = result.embeddings.some((vector) => vector.length !== request.dimensions);
    if (dimensionsUnsupported || wrongSize) {
      throw new CompletionRequestError(
        `This provider cannot return ${request.dimensions}-dimension embeddings for ${request.model}.`,
        true,
      );
    }
  }
  if (result.embeddings.length !== values.length) {
    throw new Error(
      `Upstream returned ${result.embeddings.length} embeddings for ${values.length} inputs.`,
    );
  }
  const promptTokens = result.usage?.tokens ?? 0;
  const elapsed = Date.now() - startedAt;
  await settle({
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: 0,
      completion_tokens_details: { reasoning_tokens: null },
      prompt_tokens_details: {
        cached_tokens: null,
        written_cache_tokens: null,
      },
    },
    finishReason: "stop",
    genTime: elapsed,
    ttft: elapsed,
  });
  const base64 = request.encoding_format === "base64";
  return {
    object: "list",
    data: result.embeddings.map((embedding, index) => ({
      object: "embedding" as const,
      index,
      embedding: base64 ? encodeBase64Vector(embedding) : embedding,
    })),
    model: request.model,
    usage: { prompt_tokens: promptTokens, total_tokens: promptTokens },
  };
}

/**
 * Route one embeddings request and produce the OpenAI-compatible response: the catalogue type
 * gate refuses chat models before routing, attempts fail over whole-request (vectors are
 * all-or-nothing per attempt, never mixed across providers), and the committed attempt settles
 * exactly one `embedding`-kind usage row priced on input tokens. Capture follows the key's
 * settings through the protocol-tagged hook: full sealed inputs under `records_inputs` and the
 * complete served vectors under `records_outputs` when opted in, fingerprints otherwise.
 */
export async function createEmbedding(
  request: Embeddings_RequestBody_Type,
  context: EmbeddingContext,
): Promise<Response> {
  return runCompletion<Embeddings_Response_Type>({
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
    spec: embeddingsSpec,
    model: request.model,
    kind: "embedding",
    stream: false,
    session: Promise.resolve(undefined),
    attemptNonStreaming: async (provider, settle) => ({
      ok: true,
      value: await runEmbeddingAttempt(request, provider, settle, context.signal),
    }),
  });
}
