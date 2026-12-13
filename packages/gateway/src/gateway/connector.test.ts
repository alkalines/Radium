import assert from "node:assert/strict";
import { test } from "bun:test";

import { isSupportedNpm, mapModelsDevModel } from "contracts/gateway/models-dev";
import { providerNpmSchema } from "contracts/gateway/provider";

import type { GatewayDeps } from "../deps";
import { createRoutedProvider, type RoutedProvider } from "./connector";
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

test("google-vertex hosted auth stays unsupported", () => {
  assert.equal(providerNpmSchema.safeParse("@ai-sdk/google-vertex").success, false);
  assert.equal(isSupportedNpm("@ai-sdk/google-vertex"), false);
  assert.equal(isSupportedNpm("@ai-sdk/google"), true);
});
