import { APICallError, InvalidArgumentError } from "ai";
import type {
  Experimental_DecisionModelV4,
  Experimental_DecisionModelV4CallOptions,
  Experimental_ExtractionModelV4,
  Experimental_ExtractionModelV4CallOptions,
  Experimental_DecisionModelV4StatePart,
  JSONValue,
  SharedV4ProviderMetadata,
  SharedV4ProviderOptions,
} from "@ai-sdk/provider";
import * as z from "zod";

import {
  decisionQuestionsToWire,
  decisionWireAnswersToSpec,
  extractionFieldsToWire,
  extractionWireAnswersToSpec,
  isRecordValue,
  type ExtendedExtractionField,
} from "./translate";

/*
 * Gateway-owned OpenRouter decision/extraction models over the alpha endpoints. The stable
 * `@openrouter/ai-sdk-provider@3.1.0` exposes only the legacy evaluation model (choice/score/
 * boolean; its response schema rejects `box` and refusal answers) and no extraction model, so
 * the connector implements the provider-spec contracts itself here, behind the same
 * limit-capture fetch every other adapter uses. Answer parsing is envelope-strict but
 * payload-loose: unknown answer fields and types pass through to the service translation.
 */

/** The slice of `fetch` the alpha models use (the connector's limit-capture fetch fits). */
export type DecisionsFetch = (url: string, init?: RequestInit) => Promise<Response>;

export type OpenRouterDecisionsConfig = {
  apiKey: string;
  /** Snapshot `api` base (e.g. `https://openrouter.ai/api/v1`); decisions origin derives from it. */
  baseURL?: string;
  /** Explicit alpha origin for proxy bases not ending in `/v1`. */
  decisionsBaseURL?: string;
  headers?: Record<string, string>;
  fetch?: DecisionsFetch;
};

/**
 * Derive the alpha origin: an explicit `decisionsBaseURL` wins; a base ending in `/v1` swaps
 * that segment for `/alpha`; the default OpenRouter origin is used when no base is configured.
 */
export function openRouterDecisionsBaseURL(config: OpenRouterDecisionsConfig): string {
  if (config.decisionsBaseURL) return config.decisionsBaseURL.replace(/\/+$/, "");
  if (!config.baseURL) return "https://openrouter.ai/api/alpha";
  const base = config.baseURL.replace(/\/+$/, "");
  if (!base.endsWith("/v1")) {
    throw new Error(
      "OpenRouter decisions require a base URL ending in /v1 or an explicit decisionsBaseURL.",
    );
  }
  return `${base.slice(0, -"/v1".length)}/alpha`;
}

const wireAnswer = z.object({ type: z.string() }).loose();
const wireResponse = z
  .object({
    id: z.string().optional(),
    model: z.string().optional(),
    provider: z.string().optional(),
    answers: z.record(z.string(), wireAnswer),
    usage: z
      .object({
        input_tokens: z.number().optional(),
        output_tokens: z.number().optional(),
        cost: z.number().optional(),
      })
      .loose()
      .optional(),
    annotations: z.optional(z.array(z.unknown())),
    truncated: z.optional(z.boolean()),
  })
  .loose();

type WireResponse = z.infer<typeof wireResponse>;

function base64Of(data: Uint8Array | string): string {
  return typeof data === "string" ? data : Buffer.from(data).toString("base64");
}

/** Inline file data as a data URL; URL parts stay URLs and other variants are rejected. */
function fileDataUrl(
  part: Extract<Experimental_DecisionModelV4StatePart, { type: "file" }>,
): string {
  const { mediaType, data } = part;
  if (data.type === "url") return data.url.href;
  if (data.type !== "data") {
    throw new InvalidArgumentError({
      parameter: "state",
      value: mediaType,
      message: "OpenRouter decisions state requires inline file data or a URL.",
    });
  }
  return `data:${mediaType};base64,${base64Of(data.data)}`;
}

/** One provider-spec state part to its OpenRouter wire item (assets stay referenced by key). */
function partToWire(
  part: Experimental_DecisionModelV4StatePart,
  assets: Record<string, unknown> | undefined,
): unknown {
  switch (part.type) {
    case "text":
      // A text part naming an asset key is the reference itself, as written upstream.
      return assets && Object.hasOwn(assets, part.text)
        ? part.text
        : { type: "text", text: part.text };
    case "json":
      return part.value;
    case "file": {
      const { mediaType, data } = part;
      if (mediaType.startsWith("image/")) {
        return { type: "image_url", image_url: { url: fileDataUrl(part) } };
      }
      if (mediaType.startsWith("audio/")) {
        if (data.type !== "data") {
          throw new InvalidArgumentError({
            parameter: "state",
            value: mediaType,
            message: "OpenRouter audio state parts require inline audio data.",
          });
        }
        return {
          type: "input_audio",
          input_audio: { data: base64Of(data.data), format: mediaType.slice("audio/".length) },
        };
      }
      if (mediaType.startsWith("video/")) {
        return { type: "video_url", video_url: { url: fileDataUrl(part) } };
      }
      throw new InvalidArgumentError({
        parameter: "state",
        value: mediaType,
        message: `OpenRouter decisions state cannot carry ${mediaType} file parts.`,
      });
    }
  }
}

function stateToWire(
  parts: readonly Experimental_DecisionModelV4StatePart[],
  assets: Record<string, unknown> | undefined,
): unknown {
  if (parts.length === 1) {
    const [only] = parts;
    if (only?.type === "text") return only.text;
    if (only?.type === "json") return only.value;
  }
  return parts.map((part) => partToWire(part, assets));
}

/** Extractions state is one string upstream: text parts join, JSON parts stringify. */
function extractionStateToWire(parts: readonly Experimental_DecisionModelV4StatePart[]): string {
  return parts
    .map((part) => {
      if (part.type === "text") return part.text;
      if (part.type === "json") return JSON.stringify(part.value);
      throw new InvalidArgumentError({
        parameter: "state",
        value: part.mediaType,
        message: "OpenRouter extractions read state text; put files in assets instead.",
      });
    })
    .join("\n");
}

function openrouterOptions(options: SharedV4ProviderOptions | undefined) {
  const value = options?.openrouter;
  return isRecordValue(value) ? value : undefined;
}

function envelopeOf(value: Record<string, unknown> | undefined) {
  if (!value) return {};
  const envelope: Record<string, unknown> = {};
  for (const key of ["provider", "user", "session_id", "trace", "assets"]) {
    if (value[key] !== undefined) envelope[key] = value[key];
  }
  return envelope;
}

async function postAlpha(
  config: OpenRouterDecisionsConfig,
  path: "/decisions" | "/extractions",
  body: Record<string, unknown>,
  abortSignal: AbortSignal | undefined,
): Promise<{ parsed: WireResponse; raw: unknown; headers: Record<string, string> }> {
  const url = `${openRouterDecisionsBaseURL(config)}${path}`;
  const doFetch = config.fetch ?? fetch;
  let response: Response;
  try {
    response = await doFetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
        ...config.headers,
      },
      body: JSON.stringify(body),
      signal: abortSignal,
    });
  } catch (error) {
    if (abortSignal?.aborted) throw error;
    throw new APICallError({
      message: error instanceof Error ? error.message : "OpenRouter request failed.",
      url,
      requestBodyValues: {},
      cause: error,
    });
  }
  const headers = Object.fromEntries(response.headers.entries());
  const raw: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const upstreamMessage =
      isRecordValue(raw) && isRecordValue(raw.error) && typeof raw.error.message === "string"
        ? raw.error.message
        : `OpenRouter alpha request failed (${response.status}).`;
    throw new APICallError({
      message: upstreamMessage,
      url,
      requestBodyValues: {},
      statusCode: response.status,
      responseBody: raw === undefined ? undefined : JSON.stringify(raw),
      responseHeaders: headers,
    });
  }
  const parsed = wireResponse.safeParse(raw);
  if (!parsed.success || !raw) {
    throw new APICallError({
      message: "OpenRouter alpha response did not match the expected envelope.",
      url,
      requestBodyValues: {},
      statusCode: 502,
      responseBody: raw === undefined ? undefined : JSON.stringify(raw),
      responseHeaders: headers,
    });
  }
  return { parsed: parsed.data, raw, headers };
}

/** The gateway-owned OpenRouter decision model (`POST /api/alpha/decisions`). */
export function createOpenRouterDecisionModel(
  modelId: string,
  config: OpenRouterDecisionsConfig,
): Experimental_DecisionModelV4 {
  return {
    specificationVersion: "v4",
    provider: "openrouter",
    modelId,
    supportedQuestionTypes: ["choice", "score", "boolean", "box"],
    async doDecide(options: Experimental_DecisionModelV4CallOptions) {
      const envelope = openrouterOptions(options.providerOptions);
      const assets = isRecordValue(envelope?.assets) ? envelope.assets : undefined;
      const body: Record<string, unknown> = {
        model: modelId,
        state: stateToWire(options.state, assets),
        questions: decisionQuestionsToWire(options.questions),
        ...envelopeOf(envelope),
      };
      const { parsed, raw, headers } = await postAlpha(
        config,
        "/decisions",
        body,
        options.abortSignal,
      );
      const { answers, metadata } = decisionWireAnswersToSpec(parsed.answers);
      const openrouterMeta: Record<string, JSONValue> = {
        answers: metadata as unknown as JSONValue,
      };
      if (parsed.provider) openrouterMeta.provider = parsed.provider;
      if (parsed.usage?.cost !== undefined) openrouterMeta.usage = { cost: parsed.usage.cost };
      if (parsed.annotations) openrouterMeta.annotations = parsed.annotations as JSONValue;
      if (parsed.usage) openrouterMeta.usageDetails = parsed.usage as unknown as JSONValue;
      const providerMetadata: SharedV4ProviderMetadata = { openrouter: openrouterMeta };
      return {
        answers,
        rounding: { probabilityDecimals: 2, scoreDecimals: 2 },
        usage: parsed.usage
          ? {
              inputTokens: parsed.usage.input_tokens,
              outputTokens: parsed.usage.output_tokens,
            }
          : undefined,
        warnings: [],
        providerMetadata,
        response: { id: parsed.id, modelId: parsed.model, headers, body: raw },
      };
    },
  };
}

/** The gateway-owned OpenRouter extraction model (`POST /api/alpha/extractions`). */
export function createOpenRouterExtractionModel(
  modelId: string,
  config: OpenRouterDecisionsConfig,
): Experimental_ExtractionModelV4 {
  const model: Experimental_ExtractionModelV4 = {
    specificationVersion: "v4",
    provider: "openrouter",
    modelId,
    // The provider-spec field union has no estimate/forecast; the alpha wire does, and this
    // adapter declares the wider supported set the service prechecks against.
    supportedFieldTypes: [
      "text",
      "number",
      "date",
      "time",
      "datetime",
      "duration",
      "list",
      "estimate",
      "forecast",
    ] as unknown as Experimental_ExtractionModelV4["supportedFieldTypes"],
    async doExtract(options: Experimental_ExtractionModelV4CallOptions) {
      const envelope = openrouterOptions(options.providerOptions);
      const state = extractionStateToWire(options.state);
      const body: Record<string, unknown> = {
        model: modelId,
        state,
        fields: extractionFieldsToWire(options.fields as Record<string, ExtendedExtractionField>),
        ...(options.referenceDate ? { reference_date: options.referenceDate } : {}),
        ...envelopeOf(envelope),
      };
      const { parsed, raw, headers } = await postAlpha(
        config,
        "/extractions",
        body,
        options.abortSignal,
      );
      const openrouterMeta: Record<string, JSONValue> = {};
      if (parsed.provider) openrouterMeta.provider = parsed.provider;
      if (parsed.usage?.cost !== undefined) openrouterMeta.usage = { cost: parsed.usage.cost };
      if (parsed.usage) openrouterMeta.usageDetails = parsed.usage as unknown as JSONValue;
      if (parsed.truncated !== undefined) openrouterMeta.truncated = parsed.truncated;
      const providerMetadata: SharedV4ProviderMetadata = { openrouter: openrouterMeta };
      return {
        answers: extractionWireAnswersToSpec(parsed.answers, state),
        usage: parsed.usage
          ? {
              inputTokens: parsed.usage.input_tokens,
              outputTokens: parsed.usage.output_tokens,
            }
          : undefined,
        warnings: [],
        providerMetadata,
        response: { id: parsed.id, modelId: parsed.model, headers, body: raw },
      };
    },
  };
  return model;
}
