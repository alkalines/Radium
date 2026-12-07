import { describe, expect, it } from "vitest";
import {
  LOCAL_AI_MAX_ACTIONS,
  LOCAL_AI_MAX_ENGINES,
  LOCAL_AI_MAX_MODELS,
  LOCAL_AI_MAX_OPERATIONS,
  LOCAL_AI_MAX_PREFLIGHTS,
  LOCAL_AI_MAX_RESOLUTIONS,
  localAiReportSchema,
} from "contracts/local-ai/contract";
import type { LocalAiSnapshot, ModelInfo } from "local-ai";

import { buildLocalAiReport } from "./report.js";

/*
 * Snapshot → wire translation: fields pass through, undefined drops, invalid entries drop, and
 * every array is truncated to its contracts cap before the whole report parses.
 */

function model(index: number): ModelInfo {
  return {
    engine: "ollama",
    modelId: `model-${index}`,
    capabilities: ["chat"],
    capabilitiesKnown: true,
    state: "unloaded",
  };
}

function snapshot(overrides: Partial<LocalAiSnapshot> = {}): LocalAiSnapshot {
  return {
    engines: [
      {
        engine: "ollama",
        available: true,
        version: "0.9.0",
        storeRoot: "/models/ollama",
        endpoint: {
          url: "http://127.0.0.1:11434",
          kind: "openai-compatible",
          upstreamModelId: "llama3.1:8b",
        },
      },
    ],
    models: [model(0)],
    operations: [
      {
        clientId: "client-1",
        kind: "pull",
        engine: "ollama",
        state: "running",
        progressPercent: 42,
      },
    ],
    actions: [{ engine: "ollama", modelId: "model-0", action: "evicted", reason: "budget", at: 7 }],
    resolutions: [],
    preflights: [],
    ...overrides,
  };
}

describe("buildLocalAiReport", () => {
  it("maps a snapshot onto a parsing wire report", () => {
    const report = buildLocalAiReport("worker-1", snapshot(), 1234);
    expect(report).not.toBeNull();
    expect(localAiReportSchema.safeParse(report).success).toBe(true);
    expect(report).toMatchObject({
      workerId: "worker-1",
      observedAt: 1234,
      engines: [
        {
          engine: "ollama",
          available: true,
          version: "0.9.0",
          storeRoot: "/models/ollama",
          endpoint: { url: "http://127.0.0.1:11434", upstreamModelId: "llama3.1:8b" },
        },
      ],
      models: [{ modelId: "model-0", capabilities: ["chat"], capabilitiesKnown: true }],
      operations: [{ clientId: "client-1", kind: "pull", progressPercent: 42 }],
      actions: [{ modelId: "model-0", action: "evicted", at: 7 }],
    });
    // Undefined snapshot fields never reach the wire object.
    expect(report?.models[0]).not.toHaveProperty("digest");
    expect(report?.engines[0]).not.toHaveProperty("reason");
  });

  it("truncates every array to its contracts cap so oversize snapshots still parse", () => {
    const big = snapshot({
      engines: Array.from({ length: LOCAL_AI_MAX_ENGINES + 10 }, () => ({
        engine: "ollama" as const,
        available: true,
      })),
      models: Array.from({ length: 600 }, (_, index) => model(index)),
      operations: Array.from({ length: LOCAL_AI_MAX_OPERATIONS + 10 }, (_, index) => ({
        clientId: `client-${index}`,
        kind: "pull" as const,
        state: "succeeded" as const,
      })),
      actions: Array.from({ length: LOCAL_AI_MAX_ACTIONS + 10 }, () => ({
        engine: "ollama" as const,
        modelId: "model-0",
        action: "loaded" as const,
        at: 1,
      })),
      resolutions: Array.from({ length: LOCAL_AI_MAX_RESOLUTIONS + 4 }, () => ({
        reference: "llama3.1:8b",
        source: "engine-tag" as const,
        gated: "unknown" as const,
        variants: [],
      })),
      preflights: Array.from({ length: LOCAL_AI_MAX_PREFLIGHTS + 4 }, () => ({
        reference: "llama3.1:8b",
        servingEngines: [],
        footprintKnown: false,
        sufficiency: "unknown" as const,
        hardwareKnown: false,
        evidence: [],
      })),
    });
    const report = buildLocalAiReport("worker-1", big, 1);
    expect(report?.engines).toHaveLength(LOCAL_AI_MAX_ENGINES);
    expect(report?.models).toHaveLength(LOCAL_AI_MAX_MODELS);
    expect(report?.operations).toHaveLength(LOCAL_AI_MAX_OPERATIONS);
    expect(report?.actions).toHaveLength(LOCAL_AI_MAX_ACTIONS);
    expect(report?.resolutions).toHaveLength(LOCAL_AI_MAX_RESOLUTIONS);
    expect(report?.preflights).toHaveLength(LOCAL_AI_MAX_PREFLIGHTS);
    expect(localAiReportSchema.safeParse(report).success).toBe(true);
  });

  it("drops invalid entries instead of failing the whole report", () => {
    const report = buildLocalAiReport(
      "worker-1",
      snapshot({
        models: [
          model(0),
          // Not a hex sha256 digest: the contracts schema refuses this entry alone.
          { ...model(1), digest: "not-a-digest" },
        ],
        operations: [
          // A local import is a manager operation, not a wire command kind.
          { clientId: "client-9", kind: "import", state: "succeeded" },
          { clientId: "client-1", kind: "pull", state: "running" },
        ],
      }),
      1,
    );
    expect(report?.models.map((entry) => entry.modelId)).toEqual(["model-0"]);
    expect(report?.operations.map((entry) => entry.clientId)).toEqual(["client-1"]);
  });

  it("returns null when the report as a whole cannot parse", () => {
    expect(buildLocalAiReport("", snapshot(), 1)).toBeNull();
  });
});
