import { describe, expect, test } from "bun:test";

import { LocalAiError } from "./errors.js";
import {
  applyResidency,
  planResidency,
  type ResidencyAction,
  type ResidencyDesired,
} from "./residency.js";
import type { EngineAdapter, EngineId, ModelInfo, ModelState, ResidencyPolicy } from "./types.js";

const NOW = 10_000_000;

function makeModel(
  engine: EngineId,
  modelId: string,
  overrides: Partial<ModelInfo> = {},
): ModelInfo {
  return {
    engine,
    modelId,
    capabilities: [],
    capabilitiesKnown: false,
    state: "loaded",
    ...overrides,
  };
}

function desired(
  perModel: Record<string, ResidencyPolicy>,
  budgets: Partial<Record<EngineId, { maxModels: number; maxBytes?: number }>> = {},
): ResidencyDesired {
  return {
    perModel: new Map(Object.entries(perModel)),
    budgets: new Map(Object.entries(budgets)) as ResidencyDesired["budgets"],
  };
}

describe("planResidency idle TTL", () => {
  test("unloads a loaded on-demand model idle past its TTL, never one with unknown last-used", () => {
    const models = [
      makeModel("ollama", "idle", { lastUsedAt: NOW - 601_000 }),
      makeModel("ollama", "unknown-used", {}),
      makeModel("ollama", "fresh", { lastUsedAt: NOW - 1_000 }),
      makeModel("ollama", "unloaded-idle", { state: "unloaded", lastUsedAt: 0 }),
    ];
    const actions = planResidency({
      models,
      desired: desired({
        "ollama:idle": { mode: "on_demand", idleTtlSeconds: 600 },
        "ollama:unknown-used": { mode: "on_demand", idleTtlSeconds: 600 },
        "ollama:fresh": { mode: "on_demand", idleTtlSeconds: 600 },
        "ollama:unloaded-idle": { mode: "on_demand", idleTtlSeconds: 600 },
      }),
      now: NOW,
    });
    expect(actions).toEqual([
      { engine: "ollama", modelId: "idle", action: "unloaded", reason: "idle-ttl" },
    ]);
  });

  test("on-demand alone does not auto-load an unloaded model", () => {
    const actions = planResidency({
      models: [makeModel("ollama", "cold", { state: "unloaded" })],
      desired: desired({ "ollama:cold": { mode: "on_demand" } }),
      now: NOW,
    });
    expect(actions).toEqual([]);
  });
});

describe("planResidency budget", () => {
  test("evicts least-recently-used first and skips the pinned model even when it is LRU", () => {
    const models = [
      makeModel("ollama", "pinned", { lastUsedAt: 0 }),
      makeModel("ollama", "old", { lastUsedAt: 1_000 }),
      makeModel("ollama", "newer", { lastUsedAt: 2_000 }),
    ];
    const actions = planResidency({
      models,
      desired: desired({ "ollama:pinned": { mode: "manual" } }, { ollama: { maxModels: 1 } }),
      now: NOW,
    });
    expect(actions).toEqual([
      { engine: "ollama", modelId: "old", action: "evicted", reason: "budget" },
      { engine: "ollama", modelId: "newer", action: "evicted", reason: "budget" },
    ]);
  });

  test("unknown-state and busy models are never evicted; unknown last-used is protected", () => {
    const models = [
      makeModel("hipfire", "mystery", { state: "unknown" as ModelState, lastUsedAt: 0 }),
      makeModel("hipfire", "starting", { state: "starting", lastUsedAt: 0 }),
      makeModel("hipfire", "never-used", {}),
      makeModel("hipfire", "evictable", { lastUsedAt: 1_000 }),
    ];
    const actions = planResidency({
      models,
      desired: desired({}, { hipfire: { maxModels: 1 } }),
      now: NOW,
    });
    // Residents are starting + never-used + evictable (3 > 1); only evictable may go.
    expect(actions).toEqual([
      { engine: "hipfire", modelId: "evictable", action: "evicted", reason: "budget" },
    ]);
  });

  test("byte budgets evict until the known resident bytes fit", () => {
    const models = [
      makeModel("ollama", "a", { lastUsedAt: 1_000, sizeBytes: 600 }),
      makeModel("ollama", "b", { lastUsedAt: 2_000, sizeBytes: 600 }),
    ];
    const actions = planResidency({
      models,
      desired: desired({}, { ollama: { maxModels: 10, maxBytes: 1_000 } }),
      now: NOW,
    });
    expect(actions).toEqual([
      { engine: "ollama", modelId: "a", action: "evicted", reason: "budget" },
    ]);
  });
});

/** An adapter record whose ollama unload follows `unloadImpl`; other engines are inert. */
function adaptersWith(
  unloadImpl: (modelId: string) => Promise<ModelInfo>,
): Record<EngineId, EngineAdapter> {
  const inert = (id: EngineId): EngineAdapter => {
    const model: ModelInfo = {
      engine: id,
      modelId: "m",
      capabilities: [],
      capabilitiesKnown: false,
      state: "loaded",
    };
    return {
      id,
      detect: async () => ({ engine: id, available: true }),
      capabilityMatrix: () => ({ engine: id, formats: [], unloadSupport: "unsupported" }),
      list: async () => [],
      inspect: async () => null,
      pull: async () => model,
      remove: async () => {},
      load: async () => model,
      unload: async () => model,
      start: async () => model,
      stop: async () => model,
      health: async () => false,
      tailLog: async () => [],
      storeRoot: async () => ({ engine: id, relocatable: true }),
      close: async () => {},
    };
  };
  const adapters: Record<EngineId, EngineAdapter> = {
    "docker-model-runner": inert("docker-model-runner"),
    "vllm-docker": inert("vllm-docker"),
    ollama: inert("ollama"),
    hipfire: inert("hipfire"),
    "custom-image": inert("custom-image"),
  };
  const ollama = adapters.ollama;
  adapters.ollama = { ...ollama, unload: async (modelId) => unloadImpl(modelId) };
  return adapters;
}

describe("applyResidency", () => {
  test("LOCAL_AI_UNSUPPORTED unload is reported unsupported, not applied", async () => {
    const adapters = adaptersWith(async (modelId) => {
      if (modelId === "blocked") throw new LocalAiError("LOCAL_AI_UNSUPPORTED");
      return makeModel("ollama", modelId, { state: "unloaded" });
    });
    const actions: ResidencyAction[] = [
      { engine: "ollama", modelId: "blocked", action: "evicted", reason: "budget" },
      { engine: "ollama", modelId: "fine", action: "unloaded", reason: "idle-ttl" },
    ];
    const result = await applyResidency(adapters, actions);
    expect(result.applied).toEqual([
      { engine: "ollama", modelId: "fine", action: "unloaded", reason: "idle-ttl" },
    ]);
    expect(result.unsupported).toEqual([
      { engine: "ollama", modelId: "blocked", action: "evicted", reason: "budget" },
    ]);
  });
});
