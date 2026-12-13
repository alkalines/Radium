import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createChatGPTProxyProvider } from "@opencoredev/loginwithchatgpt-ai";
import { createOpenRouter, type OpenRouterChatSettings } from "@openrouter/ai-sdk-provider";
import type { ProviderNpm } from "contracts/gateway/provider";
import type { LanguageModel } from "ai";

import type { GatewayDeps } from "../deps";
import { createRadiumLocalAiProvider } from "./local-ai-provider";
import { limitAdapter } from "../limits/adapters";
import { createLimitCapture, type LimitCapture } from "../limits/capture";
import {
  CHATGPT_SUBSCRIPTION_NPM,
  CHATGPT_SUBSCRIPTION_PATH,
  createChatGPTSubscriptionFetch,
} from "../subscriptions/chatgpt";
import type { RoutableTarget } from "./routing/state";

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

const appHeaders = {
  "HTTP-Referer": "https://github.com/alkalines/Radium",
  "X-Title": "Radium Chatroom",
};

/** AI SDK model factory per provider adapter package (port of Convex `src/providers.ts`). */
const connectors: Record<ProviderNpm, (config: ConnectorConfig) => Connector> = {
  "@openrouter/ai-sdk-provider": (config) => (model, settings) =>
    createOpenRouter({
      apiKey: config.apiKey,
      baseURL: config.baseURL,
      appName: "Radium Chatroom",
      appUrl: "https://github.com/alkalines/Radium",
      headers: appHeaders,
      fetch: config.fetch,
      // Request values pass through unvalidated (as in Convex); OpenRouter rejects unknown efforts.
    }).chat(model, (settings ?? {}) as OpenRouterChatSettings),
  "@ai-sdk/openai": (config) => (model) =>
    createOpenAI({
      apiKey: config.apiKey,
      baseURL: config.baseURL,
      headers: appHeaders,
      fetch: config.fetch,
    }).responses(model),
  "@ai-sdk/openai-compatible": (config) => {
    const baseURL = config.baseURL;
    if (!baseURL) throw new Error("OpenAI-compatible providers require a base URL.");
    return (model) =>
      createOpenAICompatible({
        name: config.name,
        apiKey: config.apiKey,
        baseURL,
        headers: appHeaders,
        fetch: config.fetch,
      })(model);
  },
  "@ai-sdk/anthropic": (config) => (model) =>
    createAnthropic({
      apiKey: config.apiKey,
      baseURL: config.baseURL,
      headers: appHeaders,
      fetch: config.fetch,
    }).chat(model),
  // Google AI Studio (API-key) providers speak the Interactions API only; Vertex
  // (`@ai-sdk/google-vertex`, OAuth/service-account auth) stays unsupported.
  "@ai-sdk/google": (config) => (model) =>
    createGoogleGenerativeAI({
      apiKey: config.apiKey,
      baseURL: config.baseURL,
      headers: appHeaders,
      fetch: config.fetch,
    }).interactions(model),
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
    return (model) => provider.languageModel(model);
  },
  "@opencoredev/loginwithchatgpt-ai": (config) => {
    const upstream = config.fetch;
    if (!upstream) throw new Error("ChatGPT Subscription requires a session proxy.");
    return (model, settings) => {
      const requested = settings?.reasoning?.effort;
      const effort = requested === "minimal" ? "low" : requested;
      const supported =
        effort !== undefined && ["none", "low", "medium", "high", "xhigh"].includes(effort);
      return createChatGPTProxyProvider({
        basePath: `https://radium.internal${CHATGPT_SUBSCRIPTION_PATH}`,
        fetch: upstream,
        headers: supported ? { "x-login-with-chatgpt-reasoning-effort": effort } : undefined,
      })(model);
    };
  },
};

/** A routed provider credential and its AI SDK model factory for one attempt. */
export type RoutedProvider = {
  info: RoutableTarget;
  connector: Connector;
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

  const adapter = limitAdapter({
    npm: target.npm,
    api: target.baseURL,
    oauth_flow: target.oauthFlow,
  });
  const limits = adapter ? createLimitCapture(adapter) : undefined;

  return {
    info: target,
    connector: connectors[target.npm]({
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
    }),
    ...(limits ? { limits } : {}),
  };
}
