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
    presets: [],
    catalogue: [],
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
  it("preserves a Hipfire admission projection through wire validation", () => {
    const hipfireFit = {
      baseBytes: 6_000_000_000,
      bytesPerToken: 16512,
      kvMode: "fp8",
      contextLength: 32768,
    };
    const report = buildLocalAiReport(
      "worker-1",
      snapshot({ models: [{ ...model(0), engine: "hipfire", hipfireFit }] }),
      1234,
    );
    expect(localAiReportSchema.parse(report).models[0]?.hipfireFit).toEqual(hipfireFit);
  });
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

  it("carries a failed operation's engine-output excerpt, defensively sliced to the wire caps", () => {
    const report = buildLocalAiReport(
      "worker-1",
      snapshot({
        operations: [
          {
            clientId: "client-7",
            kind: "load",
            engine: "docker-model-runner",
            modelId: "ai/broken-ocr",
            state: "failed",
            errorCode: "LOCAL_AI_FAILED",
            detail: [...Array.from({ length: 60 }, (_, i) => `line ${i}`), "x".repeat(900)],
          },
        ],
      }),
      1,
    );
    expect(localAiReportSchema.safeParse(report).success).toBe(true);
    const operation = report?.operations[0];
    expect(operation?.errorCode).toBe("LOCAL_AI_FAILED");
    expect(operation?.detail).toHaveLength(48);
    expect(operation?.detail?.at(-1)).toHaveLength(512);
  });
});

describe("buildLocalAiReport amendment fields", () => {
  it("carries hardware figures, model KV facts, and a custom declaration onto the wire", () => {
    const customModel: ModelInfo = {
      engine: "custom-image",
      modelId: "unlimited-ocr",
      name: "baidu/Unlimited-OCR",
      capabilities: ["ocr"],
      capabilitiesKnown: true,
      state: "loaded",
      trainedMaxContext: 32768,
      kv: { layers: 12, kvHeads: 10, headDim: 128 },
      activeRequests: 3,
      waitingRequests: 1,
      maxConcurrent: 8,
      declaration: {
        id: "unlimited-ocr",
        label: "baidu/Unlimited-OCR",
        image: "vllm/vllm-openai:unlimited-ocr",
        argv: ["{model}", "--max-model-len", "{context}"],
        port: 8010,
        containerPort: 8000,
        gpuFlags: ["--gpus=all"],
        mounts: [],
        healthPath: "/health",
        capabilities: ["ocr"],
        envNames: [],
        endpointKind: "openai-compatible",
        endpointPath: "/v1",
        reference: "baidu/Unlimited-OCR",
        kv: { layers: 12, kvHeads: 10, headDim: 128 },
      },
    };
    const report = buildLocalAiReport(
      "worker-1",
      snapshot({
        models: [customModel],
        hardware: { vramBytes: 24_000, freeRamBytes: 60_000, totalRamBytes: 64_000 },
      }),
      1234,
    );
    expect(report?.hardware).toEqual({
      vramBytes: 24_000,
      freeRamBytes: 60_000,
      totalRamBytes: 64_000,
    });
    expect(report?.models[0]).toMatchObject({
      modelId: "unlimited-ocr",
      trainedMaxContext: 32768,
      kv: { layers: 12, kvHeads: 10, headDim: 128 },
      activeRequests: 3,
      waitingRequests: 1,
      maxConcurrent: 8,
      declaration: {
        id: "unlimited-ocr",
        image: "vllm/vllm-openai:unlimited-ocr",
        containerPort: 8000,
        gpuFlags: ["--gpus=all"],
        endpointKind: "openai-compatible",
      },
    });
    expect(localAiReportSchema.safeParse(report).success).toBe(true);
  });

  it("omits hardware when no figure is known", () => {
    const report = buildLocalAiReport("worker-1", snapshot({ hardware: {} }), 1234);
    expect(report?.hardware).toBeUndefined();
  });

  it("carries per-device figures and engine formats through the bounded report", () => {
    const report = buildLocalAiReport(
      "worker-1",
      snapshot({
        hardware: {
          vramBytes: 48_000,
          devices: [
            {
              index: 0,
              name: "GPU A",
              vendor: "NVIDIA",
              vramTotalBytes: 24_000,
              vramUsedBytes: 100,
            },
            { index: 1, vramTotalBytes: 24_000 },
          ],
        },
      }),
      1234,
    );
    expect(report?.hardware?.devices).toEqual([
      { index: 0, name: "GPU A", vendor: "NVIDIA", vramTotalBytes: 24_000, vramUsedBytes: 100 },
      { index: 1, vramTotalBytes: 24_000 },
    ]);
    expect(localAiReportSchema.safeParse(report).success).toBe(true);
  });

  it("carries presets as pull options with their image and capabilities", () => {
    const report = buildLocalAiReport(
      "worker-1",
      snapshot({
        presets: [
          {
            id: "unlimited-ocr",
            label: "baidu/Unlimited-OCR",
            description: "OCR on a dedicated image",
            image: "vllm/vllm-openai:unlimited-ocr",
            argv: [],
            port: 8010,
            healthPath: "/health",
            capabilities: ["ocr"],
            envNames: [],
            endpointKind: "openai-compatible",
          },
        ],
      }),
      1234,
    );
    expect(report?.presets).toEqual([
      {
        id: "unlimited-ocr",
        label: "baidu/Unlimited-OCR",
        description: "OCR on a dedicated image",
        image: "vllm/vllm-openai:unlimited-ocr",
        capabilities: ["ocr"],
      },
    ]);
    expect(localAiReportSchema.safeParse(report).success).toBe(true);
  });

  it("carries catalogue entries bounded, dropping malformed ones without sinking the report", () => {
    const entries = Array.from({ length: 140 }, (_, index) => ({
      engine: "hipfire" as const,
      tag: `qwen3.5:${index}b`,
      sizeBytes: 1_000_000 * (index + 1),
      downloaded: index % 2 === 0,
    }));
    const report = buildLocalAiReport(
      "worker-1",
      snapshot({
        catalogue: [
          // Oversized strings slice down instead of dropping; a negative size drops the entry.
          { engine: "hipfire", tag: "x".repeat(200), description: "y".repeat(600) },
          { engine: "hipfire", tag: "bad-size", sizeBytes: -1 },
          ...entries,
        ],
      }),
      1234,
    );
    expect(report).not.toBeNull();
    expect(report?.catalogue).toHaveLength(128);
    expect(report?.catalogue?.[0]?.tag).toHaveLength(128);
    expect(report?.catalogue?.[0]?.description).toHaveLength(512);
    expect(report?.catalogue?.[1]).toEqual({
      engine: "hipfire",
      tag: "qwen3.5:0b",
      sizeBytes: 1_000_000,
      downloaded: true,
    });
    expect(localAiReportSchema.safeParse(report).success).toBe(true);
  });
});
