import { InvalidArgumentError } from "ai";
import type {
  Experimental_DecisionModelV4Result,
  Experimental_DecisionModelV4StatePart,
  Experimental_ExtractionModelV4Result,
  SharedV4ProviderOptions,
} from "@ai-sdk/provider";

import type { RoutedProvider } from "../connector";
import {
  CompletionRequestError,
  openAIProtocolErrorResponse,
  openAIStreamErrorFrame,
  runCompletion,
  type PipelineCompletionContext,
  type ProtocolSpec,
} from "../pipeline";
import { routingOptions } from "../routing/extensions";
import { extractRoutingSessionFromTexts, explicitClientSessionId } from "../routing/session";
import type { Generation } from "../usage";
import {
  envelopeProviderOptions,
  isRecordValue,
  translateDecisionAnswers,
  translateExtractionAnswers,
  translateFields,
  translateQuestions,
  translateState,
  type ExtendedExtractionField,
} from "./translate";
import type {
  Decisions_Response_Type,
  Decisions_RequestBody_Type,
  Extractions_RequestBody_Type,
} from "./types";

/** Server-authorized context of one decisions/extractions call (see {@link PipelineCompletionContext}). */
export type DecisionsContext = PipelineCompletionContext;

const OPENROUTER_NPM = "@openrouter/ai-sdk-provider";

function providerMetadataOf(result: {
  providerMetadata?: Experimental_DecisionModelV4Result["providerMetadata"];
}) {
  return isRecordValue(result.providerMetadata) ? result.providerMetadata : undefined;
}

/** Upstream-reported cost, when a provider surfaces it in metadata (OpenRouter models do). */
function reportedCostOf(metadata: Record<string, unknown> | undefined): number | undefined {
  if (!metadata) return undefined;
  for (const value of Object.values(metadata)) {
    if (
      isRecordValue(value) &&
      isRecordValue(value.usage) &&
      typeof value.usage.cost === "number"
    ) {
      return value.usage.cost;
    }
  }
  return undefined;
}

function providerNameOf(
  metadata: Record<string, unknown> | undefined,
  provider: RoutedProvider,
): string {
  const openrouter = metadata?.openrouter;
  return isRecordValue(openrouter) && typeof openrouter.provider === "string"
    ? openrouter.provider
    : provider.info.slug;
}

function usageWire(
  result: Experimental_DecisionModelV4Result | Experimental_ExtractionModelV4Result,
  reportedCost: number | undefined,
) {
  const metadata = providerMetadataOf(result);
  const openrouter = isRecordValue(metadata?.openrouter) ? metadata.openrouter : undefined;
  const details = isRecordValue(openrouter?.usageDetails) ? openrouter.usageDetails : undefined;
  return {
    ...details,
    input_tokens: result.usage?.inputTokens ?? 0,
    output_tokens: result.usage?.outputTokens ?? 0,
    ...(reportedCost !== undefined ? { cost: reportedCost } : {}),
  };
}

function settleGeneration(
  settle: (generation: Generation) => Promise<void>,
  result: Experimental_DecisionModelV4Result | Experimental_ExtractionModelV4Result,
  startedAt: number,
  reportedCost: number | undefined,
) {
  const elapsed = Date.now() - startedAt;
  return settle({
    usage: {
      prompt_tokens: result.usage?.inputTokens ?? 0,
      completion_tokens: result.usage?.outputTokens ?? 0,
      completion_tokens_details: { reasoning_tokens: null },
      prompt_tokens_details: {
        cached_tokens: null,
        written_cache_tokens: null,
      },
    },
    finishReason: "stop",
    genTime: elapsed,
    ttft: elapsed,
    ...(reportedCost !== undefined ? { reportedCost } : {}),
  });
}

function assertAnswersEnvelope(
  result: unknown,
): asserts result is { answers: Record<string, unknown> } {
  if (!isRecordValue(result) || !isRecordValue(result.answers)) {
    throw new Error("Upstream returned a malformed decisions response.");
  }
}

/**
 * Decide every question against one routed provider and settle the committed attempt: the
 * model's declared question support is capability-checked before dispatch (unsupported types
 * fail over without an upstream call), answers pass through in wire shape including refusals,
 * and the settle callback records the input/output tokens as one `decisions`-kind row priced
 * from the reported cost when the upstream reports one.
 */
export async function runDecisionsAttempt(
  request: Decisions_RequestBody_Type,
  provider: RoutedProvider,
  settle: (generation: Generation) => Promise<void>,
  signal?: AbortSignal | null,
): Promise<Decisions_Response_Type> {
  const startedAt = Date.now();
  const model = provider.decisionModel(provider.info.modelId);
  const needed = new Set(
    Object.values(request.questions).map((question) =>
      question.type === "noul" ? "boolean" : question.type,
    ),
  );
  const unsupported = [...needed].filter((type) => !model.supportedQuestionTypes.includes(type));
  if (unsupported.length > 0) {
    throw new CompletionRequestError(
      `This provider cannot answer ${unsupported.join(", ")} questions for ${request.model}.`,
      true,
    );
  }
  const expandAssets = provider.info.npm !== OPENROUTER_NPM;
  let result: Experimental_DecisionModelV4Result;
  try {
    result = await model.doDecide({
      state: translateState(request.state, request.assets, expandAssets),
      questions: translateQuestions(request.questions),
      abortSignal: signal ?? undefined,
      providerOptions: envelopeProviderOptions({
        ...request,
        ...(expandAssets ? { assets: undefined } : {}),
      }) as SharedV4ProviderOptions | undefined,
    });
  } catch (error) {
    if (error instanceof InvalidArgumentError)
      throw new CompletionRequestError(error.message, true);
    throw error;
  }
  assertAnswersEnvelope(result);
  const metadata = providerMetadataOf(result);
  const reportedCost = reportedCostOf(metadata);
  await settleGeneration(settle, result, startedAt, reportedCost);
  const openrouter = isRecordValue(metadata?.openrouter) ? metadata.openrouter : undefined;
  return {
    id: result.response?.id ?? "",
    model: result.response?.modelId ?? request.model,
    provider: providerNameOf(metadata, provider),
    answers: translateDecisionAnswers(result),
    usage: usageWire(result, reportedCost),
    ...(Array.isArray(openrouter?.annotations) ? { annotations: openrouter.annotations } : {}),
  };
}

type ExtendedExtractionCall = {
  state: Experimental_DecisionModelV4StatePart[];
  fields: Record<string, ExtendedExtractionField>;
  referenceDate?: string;
  abortSignal?: AbortSignal;
  providerOptions?: SharedV4ProviderOptions;
};

/**
 * Extract every field from the shared state against one routed provider and settle the
 * committed attempt, mirroring {@link runDecisionsAttempt}: unsupported field types (including
 * `estimate`/`forecast` on providers without them) are capability errors before dispatch.
 */
export async function runExtractionsAttempt(
  request: Extractions_RequestBody_Type,
  provider: RoutedProvider,
  settle: (generation: Generation) => Promise<void>,
  signal?: AbortSignal | null,
): Promise<Decisions_Response_Type> {
  const startedAt = Date.now();
  const model = provider.extractionModel(provider.info.modelId);
  const supported: readonly string[] = model.supportedFieldTypes;
  const unsupported = [...new Set(Object.values(request.fields).map((field) => field.type))].filter(
    (type) => !supported.includes(type),
  );
  if (unsupported.length > 0) {
    throw new CompletionRequestError(
      `This provider cannot extract ${unsupported.join(", ")} fields for ${request.model}.`,
      true,
    );
  }
  const expandAssets = provider.info.npm !== OPENROUTER_NPM;
  const stateParts = translateState(request.state ?? "", request.assets, expandAssets);
  const call: ExtendedExtractionCall = {
    state: stateParts,
    fields: translateFields(request.fields),
    referenceDate: request.reference_date,
    abortSignal: signal ?? undefined,
    providerOptions: envelopeProviderOptions({
      ...request,
      ...(expandAssets ? { assets: undefined } : {}),
    }) as SharedV4ProviderOptions | undefined,
  };
  let result: Experimental_ExtractionModelV4Result;
  try {
    result = await (
      model.doExtract as (
        options: ExtendedExtractionCall,
      ) => Promise<Experimental_ExtractionModelV4Result>
    )(call);
  } catch (error) {
    if (error instanceof InvalidArgumentError)
      throw new CompletionRequestError(error.message, true);
    throw error;
  }
  assertAnswersEnvelope(result);
  const metadata = providerMetadataOf(result);
  const reportedCost = reportedCostOf(metadata);
  await settleGeneration(settle, result, startedAt, reportedCost);
  const openrouter = isRecordValue(metadata?.openrouter) ? metadata.openrouter : undefined;
  return {
    id: result.response?.id ?? "",
    model: result.response?.modelId ?? request.model,
    provider: providerNameOf(metadata, provider),
    answers: translateExtractionAnswers(result, stateParts),
    usage: usageWire(result, reportedCost),
    ...(openrouter?.truncated === true ? { truncated: true } : {}),
  };
}

const decisionsSpec: ProtocolSpec<Decisions_Response_Type> = {
  protocol: "decisions",
  errorResponse: openAIProtocolErrorResponse,
  // Capture stores the complete served answers as one opaque payload, before any rewrite.
  captureResponse: (capture, body) => capture?.outputPayload(body),
  streamErrorFrame: openAIStreamErrorFrame,
  rewriteId: (body, generationId) => {
    body.id = generationId;
  },
};

const extractionsSpec: ProtocolSpec<Decisions_Response_Type> = {
  ...decisionsSpec,
  protocol: "extractions",
};

function decisionsSession(
  request: Decisions_RequestBody_Type | Extractions_RequestBody_Type,
  context: DecisionsContext,
) {
  return extractRoutingSessionFromTexts(
    {},
    context.headers,
    context.chat?.chatId,
    {
      workspace: context.workspaceId,
      secret: context.deps.config.authSecret,
    },
    request,
  );
}

/**
 * Route one decisions request and produce the OpenRouter-shaped response: the catalogue type
 * gate refuses non-decisions models before routing, attempts fail over whole-request, and the
 * committed attempt settles exactly one `decisions`-kind usage row. Capture follows the key's
 * settings through the protocol-tagged hook: full sealed state (assets included) under
 * `records_inputs` and the complete served answers under `records_outputs` when opted in,
 * fingerprints otherwise.
 */
export async function createDecisions(
  request: Decisions_RequestBody_Type,
  context: DecisionsContext,
): Promise<Response> {
  return runCompletion<Decisions_Response_Type>({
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
    spec: decisionsSpec,
    model: request.model,
    kind: "decisions",
    stream: false,
    ...routingOptions(request),
    session: decisionsSession(request, context),
    clientSession: explicitClientSessionId(context.headers, request),
    attemptNonStreaming: async (provider, settle) => ({
      ok: true,
      value: await runDecisionsAttempt(request, provider, settle, context.signal),
    }),
  });
}

/** Route one extractions request; see {@link createDecisions}. */
export async function createExtraction(
  request: Extractions_RequestBody_Type,
  context: DecisionsContext,
): Promise<Response> {
  return runCompletion<Decisions_Response_Type>({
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
    spec: extractionsSpec,
    model: request.model,
    kind: "decisions",
    stream: false,
    ...routingOptions(request),
    session: decisionsSession(request, context),
    clientSession: explicitClientSessionId(context.headers, request),
    attemptNonStreaming: async (provider, settle) => ({
      ok: true,
      value: await runExtractionsAttempt(request, provider, settle, context.signal),
    }),
  });
}
