import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createChatGPTProxyProvider } from "@opencoredev/loginwithchatgpt-ai";
import { createOpenRouter, type OpenRouterChatSettings } from "@openrouter/ai-sdk-provider";
import type {
  Experimental_DecisionModelV4,
  Experimental_ExtractionModelV4,
} from "@ai-sdk/provider";
import type { ProviderNpm } from "contracts/gateway/provider";
import type { EmbeddingModel, LanguageModel } from "ai";

import {
  createOpenRouterDecisionModel,
  createOpenRouterExtractionModel,
} from "./decisions/openrouter-models";

import type { GatewayDeps } from "../deps";
import { createRadiumLocalAiProvider } from "./local-ai-provider";
import { CompletionRequestError } from "./routing/failures";
import { limitAdapter } from "../limits/adapters";
import { createLimitCapture, type LimitCapture } from "../limits/capture";
import {
  CHATGPT_SUBSCRIPTION_NPM,
  CHATGPT_SUBSCRIPTION_PATH,
  createChatGPTSubscriptionFetch,
} from "../subscriptions/chatgpt";
import type { RoutableTarget } from "./routing/state";
import { providerApiUrl } from "./media";

/** Per-request model settings the translator forwards to SDKs that take them at model creation. */
export type ConnectorModelSettings = {
  reasoning?: { effort?: string; max_tokens?: number; enabled?: boolean };
  user?: string;
  parallelToolCalls?: boolean;
  extraBody?: Record<string, unknown>;
};

type ConnectorConfig = {
  apiKey: string;
  name: string;
  baseURL?: string;
  /** Offer endpoint for the `radium-local-ai` provider (each engine offer differs). */
  endpoint?: string;
  /** Upstream model id of the picked offer, for the `radium-local-ai` provider. */
  modelId?: string;
  fetch?: typeof fetch;
};

type Connector = (model: string, settings?: ConnectorModelSettings) => LanguageModel;

/** Embedding model factory of one provider adapter; throws a capability error when unsupported. */
type EmbeddingConnector = (modelId: string) => EmbeddingModel;

/** Decision model factory of one provider adapter; throws a capability error when unsupported. */
type DecisionConnector = (modelId: string) => Experimental_DecisionModelV4;

/** Extraction model factory of one provider adapter; throws a capability error when unsupported. */
type ExtractionConnector = (modelId: string) => Experimental_ExtractionModelV4;

type ConnectorFactory = (config: ConnectorConfig) => {
  model: Connector;
  embeddingModel: EmbeddingConnector;
  decisionModel: DecisionConnector;
  extractionModel: ExtractionConnector;
};

/** Embedding capability refusal for adapters with no embeddings API (Anthropic, ChatGPT subscriptions). */
function embeddingUnsupported(npm: string): EmbeddingConnector {
  return () => {
    throw new CompletionRequestError(`This provider (${npm}) does not support embeddings.`, true);
  };
}

/** Decision capability refusal for adapters with no decision-model API. */
function decisionUnsupported(npm: string): DecisionConnector {
  return () => {
    throw new CompletionRequestError(`This provider (${npm}) does not support decisions.`, true);
  };
}

/** Extraction capability refusal for adapters with no extraction-model API. */
function extractionUnsupported(npm: string): ExtractionConnector {
  return () => {
    throw new CompletionRequestError(`This provider (${npm}) does not support extractions.`, true);
  };
}

const appHeaders = {
  "HTTP-Referer": "https://github.com/alkalines/Radium",
  "X-Title": "Radium Chatroom",
};

/** AI SDK model factory per provider adapter package (port of Convex `src/providers.ts`). */
const connectors: Record<ProviderNpm, ConnectorFactory> = {
  "@openrouter/ai-sdk-provider": (config) => {
    const openRouter = () =>
      createOpenRouter({
        apiKey: config.apiKey,
        baseURL: config.baseURL,
        appName: "Radium Chatroom",
        appUrl: "https://github.com/alkalines/Radium",
        headers: appHeaders,
        fetch: config.fetch,
        // Request values pass through unvalidated (as in Convex); OpenRouter rejects unknown efforts.
      });
    return {
      model: (model, settings) =>
        openRouter().chat(model, (settings ?? {}) as OpenRouterChatSettings),
      embeddingModel: (modelId) => openRouter().textEmbeddingModel(modelId),
      // The stable provider package has no decision/extraction model for the alpha APIs (only
      // the legacy evaluation model), so the gateway owns both over the alpha endpoints.
      decisionModel: (modelId) =>
        createOpenRouterDecisionModel(modelId, {
          apiKey: config.apiKey,
          baseURL: config.baseURL,
          headers: appHeaders,
          fetch: config.fetch,
        }),
      extractionModel: (modelId) =>
        createOpenRouterExtractionModel(modelId, {
          apiKey: config.apiKey,
          baseURL: config.baseURL,
          headers: appHeaders,
          fetch: config.fetch,
        }),
    };
  },
  "@ai-sdk/openai": (config) => {
    const openAI = () =>
      createOpenAI({
        apiKey: config.apiKey,
        baseURL: config.baseURL,
        headers: appHeaders,
        fetch: config.fetch,
      });
    return {
      model: (model) => openAI().responses(model),
      embeddingModel: (modelId) => openAI().embeddingModel(modelId),
      decisionModel: (modelId) => openAI().decisionModel(modelId),
      extractionModel: (modelId) => openAI().extractionModel(modelId),
    };
  },
  "@ai-sdk/openai-compatible": (config) => {
    const baseURL = config.baseURL;
    if (!baseURL) throw new Error("OpenAI-compatible providers require a base URL.");
    const compatible = () =>
      createOpenAICompatible({
        name: config.name,
        apiKey: config.apiKey,
        baseURL,
        headers: appHeaders,
        fetch: config.fetch,
      });
    return {
      model: (model) => compatible()(model),
      embeddingModel: (modelId) => compatible().embeddingModel(modelId),
      decisionModel: decisionUnsupported("@ai-sdk/openai-compatible"),
      extractionModel: extractionUnsupported("@ai-sdk/openai-compatible"),
    };
  },
  "@ai-sdk/anthropic": (config) => {
    const anthropic = () =>
      createAnthropic({
        apiKey: config.apiKey,
        baseURL: config.baseURL,
        headers: appHeaders,
        fetch: config.fetch,
      });
    return {
      model: (model) => anthropic().chat(model),
      // Anthropic has no embeddings API.
      embeddingModel: embeddingUnsupported("@ai-sdk/anthropic"),
      decisionModel: (modelId) => anthropic().decisionModel(modelId),
      extractionModel: (modelId) => anthropic().extractionModel(modelId),
    };
  },
  // Google AI Studio (API-key) providers speak the Interactions API for chat; Vertex
  // (`@ai-sdk/google-vertex`, OAuth/service-account auth) stays unsupported.
  "@ai-sdk/google": (config) => {
    const google = () =>
      createGoogleGenerativeAI({
        apiKey: config.apiKey,
        baseURL: config.baseURL,
        headers: appHeaders,
        fetch: config.fetch,
      });
    return {
      model: (model) => google().interactions(model),
      embeddingModel: (modelId) => google().embedding(modelId),
      decisionModel: (modelId) => google().decisionModel(modelId),
      extractionModel: (modelId) => google().extractionModel(modelId),
    };
  },
  // The one workspace Radium Local AI provider: routing picked one engine offer for this
  // attempt, and the custom provider dispatches its upstream id to that offer's endpoint.
  "radium-local-ai": (config) => {
    const endpoint = config.endpoint ?? config.baseURL;
    if (!endpoint) throw new Error("Radium Local AI offers require an engine endpoint.");
    const provider = createRadiumLocalAiProvider({
      name: config.name,
      apiKey: config.apiKey,
      headers: appHeaders,
      fetch: config.fetch,
      offers: [{ upstreamModelId: config.modelId ?? "", endpoint }],
    });
    return {
      model: (model) => provider.languageModel(model),
      embeddingModel: (modelId) => provider.embeddingModel(modelId),
      decisionModel: decisionUnsupported("radium-local-ai"),
      extractionModel: extractionUnsupported("radium-local-ai"),
    };
  },
  "@opencoredev/loginwithchatgpt-ai": (config) => {
    const upstream = config.fetch;
    if (!upstream) throw new Error("ChatGPT Subscription requires a session proxy.");
    return {
      model: (model, settings) => {
        const requested = settings?.reasoning?.effort;
        const effort = requested === "minimal" ? "low" : requested;
        const supported =
          effort !== undefined && ["none", "low", "medium", "high", "xhigh"].includes(effort);
        return createChatGPTProxyProvider({
          basePath: `https://radium.internal${CHATGPT_SUBSCRIPTION_PATH}`,
          fetch: upstream,
          headers: supported ? { "x-login-with-chatgpt-reasoning-effort": effort } : undefined,
        })(model);
      },
      // ChatGPT subscriptions serve chat completions only.
      embeddingModel: embeddingUnsupported("@opencoredev/loginwithchatgpt-ai"),
      decisionModel: decisionUnsupported("@opencoredev/loginwithchatgpt-ai"),
      extractionModel: extractionUnsupported("@opencoredev/loginwithchatgpt-ai"),
    };
  },
};

/** A routed provider credential and its AI SDK model factory for one attempt. */
export type RoutedProvider = {
  info: RoutableTarget;
  connector: Connector;
  /** Embedding model factory for one attempt; throws a capability error when unsupported. */
  embeddingModel: EmbeddingConnector;
  /** Decision model factory for one attempt; throws a capability error when unsupported. */
  decisionModel: DecisionConnector;
  /** Extraction model factory for one attempt; throws a capability error when unsupported. */
  extractionModel: ExtractionConnector;
  /** Usage-limit meters read from this attempt's upstream responses, when the provider has an adapter. */
  limits?: LimitCapture;
};

/**
 * Build the AI SDK connector for a routed credential from its decrypted `values`. The API key is
 * the first non-empty value of the provider's declared variables; throws when an API-key provider
 * has none. Subscription providers authenticate through a request-scoped session proxy. Providers
 * with a limit adapter get a fetch wrapper reading limit signals from every upstream response; for
 * ChatGPT it wraps the proxy's raw upstream fetch, since the proxy drops headers.
 */
export function createRoutedProvider(
  deps: GatewayDeps,
  target: RoutableTarget,
  values: Record<string, string>,
): RoutedProvider {
  const apiKey = target.env.map((name) => values[name]).find(Boolean);
  const subscription = target.npm === CHATGPT_SUBSCRIPTION_NPM;
  if (!apiKey && !subscription) {
    throw new Error(
      `Missing API key credential for provider ${target.slug}: ${target.env.join(", ")}`,
    );
  }

  // Stored snapshots are re-validated here, at fetch time, never trusted as written.
  if (target.baseURL) providerApiUrl(target.baseURL, target.npm);
  if (target.endpoint) providerApiUrl(target.endpoint, target.npm);
  const adapter = limitAdapter({
    npm: target.npm,
    api: target.baseURL,
    oauth_flow: target.oauthFlow,
  });
  const limits = adapter ? createLimitCapture(adapter) : undefined;

  const factory = connectors[target.npm]({
    apiKey: apiKey ?? "",
    name: target.name,
    baseURL: target.baseURL,
    endpoint: target.endpoint,
    modelId: target.modelId,
    fetch: subscription
      ? createChatGPTSubscriptionFetch(
          {
            db: deps.store.db,
            kv: deps.kv,
            secrets: deps.secrets,
            subscriptionSecret: deps.config.subscriptionSecret,
            siteUrl: deps.config.siteUrl,
          },
          values.sessionCookie ?? "",
          limits?.fetch,
        )
      : limits?.fetch,
  });

  return {
    info: target,
    connector: factory.model,
    embeddingModel: factory.embeddingModel,
    decisionModel: factory.decisionModel,
    extractionModel: factory.extractionModel,
    ...(limits ? { limits } : {}),
  };
}
