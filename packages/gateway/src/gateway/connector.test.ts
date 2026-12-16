import assert from "node:assert/strict";
import { test } from "bun:test";

import { isSupportedNpm, mapModelsDevModel } from "contracts/gateway/models-dev";
import { providerNpmSchema } from "contracts/gateway/provider";

import type { GatewayDeps } from "../deps";
import { createRoutedProvider, type RoutedProvider } from "./connector";
import { CompletionRequestError } from "./routing/failures";
import type { RoutableTarget } from "./routing/state";
import { applyRoutingPreferences } from "./routing/preferences";

test("require_parameters distinguishes reasoning offers from text-only imports", () => {
  const candidates = [false, true].map((reasoning) => {
    const id = reasoning ? "think" : "text";
    const { provider } = mapModelsDevModel("test", { id, name: id, reasoning });
    return {
      provider: id,
      priority: 0,
      weight: 1,
      supportedParameters: provider.supported_parameters,
    };
  });
  const eligible = applyRoutingPreferences(
    candidates,
    {
      allowFallbacks: true,
      requireParameters: true,
      requiredParameters: ["reasoning"],
    },
    new Map(),
  );
  assert.deepEqual(
    eligible.map((candidate) => candidate.provider),
    ["think"],
  );
});

test("google providers connect through the Interactions model factory", () => {
  const routed: RoutedProvider = createRoutedProvider(
    {} as GatewayDeps,
    {
      slug: "google",
      name: "Google",
      npm: "@ai-sdk/google",
      env: ["GOOGLE_GENERATIVE_AI_API_KEY"],
      modelId: "gemini-3.5-flash",
    } as RoutableTarget,
    { GOOGLE_GENERATIVE_AI_API_KEY: "test-key" },
  );
  const model = routed.connector("gemini-3.5-flash");
  if (typeof model === "string") throw new Error("expected a concrete model");
  assert.equal(model.modelId, "gemini-3.5-flash");
  assert.match(model.provider, /google/i);
});

function routedFor(
  npm: RoutableTarget["npm"],
  extra: Partial<RoutableTarget> = {},
): RoutedProvider {
  return createRoutedProvider(
    {} as GatewayDeps,
    {
      slug: "test-provider",
      name: "Test Provider",
      npm,
      env: ["API_KEY"],
      modelId: "embed-model",
      ...extra,
    } as RoutableTarget,
    { API_KEY: "test-key" },
  );
}

function assertEmbeddingModel(routed: RoutedProvider, modelId: string) {
  const model = routed.embeddingModel(modelId);
  if (typeof model === "string") throw new Error("expected a concrete embedding model");
  assert.equal(model.modelId, modelId);
  assert.equal(typeof model.doEmbed, "function");
}

test("embeddingModel factories produce concrete models per npm", () => {
  assertEmbeddingModel(routedFor("@ai-sdk/openai"), "text-embedding-3-small");
  assertEmbeddingModel(
    routedFor("@ai-sdk/openai-compatible", { baseURL: "http://127.0.0.1:9/v1" }),
    "bge-m3",
  );
  assertEmbeddingModel(routedFor("@openrouter/ai-sdk-provider"), "openai/text-embedding-3-small");
  assertEmbeddingModel(routedFor("@ai-sdk/google"), "gemini-embedding-001");
  assertEmbeddingModel(
    routedFor("radium-local-ai", { endpoint: "http://127.0.0.1:9/v1" }),
    "embed-model",
  );
});

test("anthropic embeddingModel refuses as a capability error", () => {
  const routed = routedFor("@ai-sdk/anthropic");
  assert.throws(
    () => routed.embeddingModel("embed-model"),
    (error: unknown) => error instanceof CompletionRequestError && error.capability,
  );
});

test("chatgpt subscription embeddingModel refuses as a capability error", () => {
  const deps = {
    store: { db: {} },
    kv: {},
    secrets: {},
    config: { subscriptionSecret: "s", siteUrl: "http://127.0.0.1" },
  } as unknown as GatewayDeps;
  const routed = createRoutedProvider(
    deps,
    {
      slug: "chatgpt",
      name: "ChatGPT",
      npm: "@opencoredev/loginwithchatgpt-ai",
      env: [],
      modelId: "gpt-5",
    } as unknown as RoutableTarget,
    { sessionCookie: "cookie" },
  );
  assert.throws(
    () => routed.embeddingModel("embed-model"),
    (error: unknown) => error instanceof CompletionRequestError && error.capability,
  );
});

test("google-vertex hosted auth stays unsupported", () => {
  assert.equal(providerNpmSchema.safeParse("@ai-sdk/google-vertex").success, false);
  assert.equal(isSupportedNpm("@ai-sdk/google-vertex"), false);
  assert.equal(isSupportedNpm("@ai-sdk/google"), true);
});
