import { describe, expect, test } from "bun:test";

import type {
  EngineCapabilityMatrix,
  HardwareSnapshot,
  KvEvidence,
  ResolvedReference,
  ResolvedVariant,
} from "./types.js";
import {
  computePreflight,
  estimateFootprint,
  fittingHipfireContext,
  contextRefusal,
  kvBytesPerToken,
  kvCacheBytes,
  PREFLIGHT_FIXED_OVERHEAD_BYTES,
  PREFLIGHT_OVERHEAD_MULTIPLIER,
  type PreflightImportHint,
  type PreflightInput,
} from "./preflight.js";

const GIB = 1024 * 1024 * 1024;
const KV: KvEvidence = { layers: 32, kvHeads: 8, headDim: 128 };

const ollamaMatrix: EngineCapabilityMatrix = {
  engine: "ollama",
  formats: ["gguf"],
  unloadSupport: "stop-mapped",
};
const vllmMatrix: EngineCapabilityMatrix = {
  engine: "vllm-docker",
  formats: ["safetensors", "safetensors-awq", "safetensors-gptq", "safetensors-fp8"],
  unloadSupport: "unsupported",
};

function fakeResolution(overrides: Partial<ResolvedReference>): ResolvedReference {
  return {
    reference: "hf.co/owner/model",
    source: "huggingface",
    repo: "owner/model",
    gated: "public",
    variants: [],
    ...overrides,
  };
}

function baseInput(overrides: Partial<PreflightInput>): PreflightInput {
  const hardware: HardwareSnapshot = { vramBytes: 24 * GIB, freeRamBytes: 64 * GIB };
  return {
    resolution: fakeResolution({ format: "gguf" }),
    variant: { id: "model.gguf", format: "gguf", sizeBytes: 8 * GIB },
    engines: [ollamaMatrix, vllmMatrix],
    detections: [
      { engine: "ollama", available: true },
      { engine: "vllm-docker", available: false, reason: "docker-unavailable" },
    ],
    hardware,
    ...overrides,
  };
}

describe("kv cache sizing", () => {
  test("Hipfire full-window cache includes per-head scales at the Qwen3.5-9B geometry", () => {
    const kv = { layers: 8, kvHeads: 4, headDim: 256 };
    expect(kvCacheBytes(kv, 32768, "fwht2", "hipfire")).toBe(340 * 1024 ** 2);
    expect(kvCacheBytes(kv, 32768, "fp8", "hipfire")).toBe(516 * 1024 ** 2);
    expect(kvCacheBytes(kv, 32768, "auto", "hipfire")).toBe(544 * 1024 ** 2);
    expect(kvBytesPerToken(kv, "fwht3+lloyd3", "hipfire")).toBe(6400);
  });

  test("local projection sizes offline without double overhead and only for its own mode", () => {
    const hipfireFit = {
      baseBytes: 6 * GIB,
      bytesPerToken: 16512,
      kvMode: "fp8",
      contextLength: 32768,
    };
    const input = { engine: "hipfire" as const, weightsBytes: 5 * GIB, hipfireFit };
    const budget = 6 * GIB + 516 * 1024 ** 2;
    const verdict = computePreflight(
      baseInput({
        resolution: fakeResolution({ format: "hipfire" }),
        variant: { id: "9b", format: "hipfire", sizeBytes: 5 * GIB },
        hipfireFit,
      }),
    );
    expect(verdict.footprintMaxBytes).toBe(budget);
    expect(fittingHipfireContext(input, budget, 262144)).toBe(32768);
    expect(fittingHipfireContext(input, budget - 1, 262144)).toBe(32256);
    expect(fittingHipfireContext(input, budget, 8192)).toBe(8192);
    const changed = { ...input, kvCacheDtype: "fwht2" };
    expect(fittingHipfireContext(changed, budget, 262144)).toBeUndefined();
    expect(
      estimateFootprint({ ...changed, kv: { layers: 8, kvHeads: 4, headDim: 256 } }).maxBytes,
    ).toBe(6 * GIB + 340 * 1024 ** 2);
  });

  test("per-token bytes scale with layers, KV heads, head dim, and dtype", () => {
    // 32 layers × 8 KV heads × 128 head dim × 2 (K and V) × 2 bytes (fp16) = 131072.
    expect(kvBytesPerToken(KV)).toBe(131072);
    expect(kvBytesPerToken(KV, "bfloat16")).toBe(131072);
    expect(kvBytesPerToken(KV, "fp8")).toBe(65536);
    expect(kvBytesPerToken(KV, "fp8_e4m3")).toBe(65536);
    // GGUF quant names are not vLLM cache dtypes: sized conservatively, never at a fantasy ½ byte.
    expect(kvBytesPerToken(KV, "q4_0")).toBe(131072);
    // Hipfire's 8-bit KV modes store Q8_0 groups (34 bytes per 32 elements): the documented
    // 34/32 bytes per element, and f32 counts its full four bytes.
    expect(kvBytesPerToken(KV, "q8")).toBe(69632);
    expect(kvBytesPerToken(KV, "q8_0")).toBe(69632);
    // Each packed head adds a four-byte scale, including independently packed values.
    expect(kvBytesPerToken(KV, "fwht4")).toBe(52224);
    expect(kvBytesPerToken(KV, "asym4")).toBe(52224);
    expect(kvBytesPerToken(KV, "fwht3")).toBe(48128);
    expect(kvBytesPerToken(KV, "turbo")).toBe(48128);
    expect(kvBytesPerToken(KV, "fwht2")).toBe(44032);
    expect(kvBytesPerToken(KV, "fwht2+q8")).toBe(44032);
    expect(kvBytesPerToken(KV, "lloyd2")).toBe(18432);
    expect(kvBytesPerToken(KV, "f32")).toBe(262144);
    expect(kvCacheBytes(KV, 8192)).toBe(1024 * 1024 * 1024);
    expect(kvCacheBytes(KV, 131072)).toBe(16 * GIB);
    expect(kvCacheBytes(KV, 131072, "fp8")).toBe(8 * GIB);
    expect(kvCacheBytes(KV, 0)).toBe(0);
  });
});

describe("computePreflight memory fit", () => {
  test("Hipfire sizes the automatic window without promising a second pool of shared RAM", () => {
    const verdict = computePreflight(
      baseInput({
        resolution: fakeResolution({
          reference: "qwen3.5:9b",
          format: "hipfire",
          kv: { layers: 8, kvHeads: 4, headDim: 256 },
        }),
        variant: { id: "9b", format: "hipfire", sizeBytes: 5 * GIB },
        engines: [{ engine: "hipfire", formats: ["hipfire"], unloadSupport: "stop-mapped" }],
        detections: [{ engine: "hipfire", available: true }],
        hardware: { vramBytes: 8 * GIB, freeRamBytes: 32 * GIB },
      }),
    );
    expect(verdict.contextLength).toBe(262144);
    expect(verdict.footprintMinBytes).toBe(9.25 * GIB);
    expect(verdict.sufficiency).toBe("insufficient_memory");
    expect(verdict.spillBytes).toBeUndefined();
  });
  test("~113 GB of weights exceed VRAM plus free RAM, with the spill named", () => {
    const weights = 113_000_000_000;
    const vram = 24 * GIB;
    const variant: ResolvedVariant = {
      id: "model-awq",
      format: "safetensors-awq",
      sizeBytes: weights,
    };
    const verdict = computePreflight(
      baseInput({
        resolution: fakeResolution({ format: "safetensors-awq" }),
        variant,
        detections: [{ engine: "vllm-docker", available: true }],
        hardware: { vramBytes: vram, freeRamBytes: 16 * GIB },
      }),
    );

    expect(verdict.sufficiency).toBe("insufficient_memory");
    expect(verdict.storageBytes).toBe(weights);
    expect(verdict.footprintMinBytes).toBe(weights);
    expect(verdict.footprintMaxBytes).toBeNull();
    expect(verdict.footprintKnown).toBe(false);
    expect(verdict.spillBytes).toBe(weights - vram);
    expect(verdict.servingEngines).toEqual([{ engine: "vllm-docker", available: true }]);
    expect(verdict.evidence).toContain("weights-only-lower-bound");
    expect(verdict.evidence.length).toBeLessThanOrEqual(16);
    expect(verdict.evidence.every((entry) => entry.length <= 256)).toBe(true);
  });

  test("raising context from 8k to 128k flips the verdict through the KV term", () => {
    const weights = 8 * GIB;
    const hardware: HardwareSnapshot = { vramBytes: 12 * GIB, freeRamBytes: 8 * GIB };
    const resolution = fakeResolution({ format: "gguf", kv: KV, trainedMaxContext: 262144 });
    const variant: ResolvedVariant = { id: "model.gguf", format: "gguf", sizeBytes: weights };

    const at8k = computePreflight(
      baseInput({ resolution, variant, hardware, contextLength: 8192 }),
    );
    expect(at8k.sufficiency).toBe("fits_gpu");
    expect(at8k.footprintKnown).toBe(true);
    expect(at8k.footprintMinBytes).toBe(weights + 1024 * 1024 * 1024);
    expect(at8k.footprintMaxBytes).toBe(
      Math.ceil((weights + 1024 * 1024 * 1024) * PREFLIGHT_OVERHEAD_MULTIPLIER) +
        PREFLIGHT_FIXED_OVERHEAD_BYTES,
    );
    expect(at8k.evidence).toContain("kv-cache-bytes:1073741824");

    const at128k = computePreflight(
      baseInput({ resolution, variant, hardware, contextLength: 131072 }),
    );
    expect(at128k.sufficiency).toBe("insufficient_memory");
    expect(at128k.footprintMinBytes).toBe(weights + 16 * GIB);
    expect((at128k.spillBytes ?? 0) > 0).toBe(true);
    expect(at128k.spillBytes).toBe((at128k.footprintMaxBytes ?? 0) - 12 * GIB);

    expect(PREFLIGHT_OVERHEAD_MULTIPLIER).toBe(1.15);
    expect(PREFLIGHT_FIXED_OVERHEAD_BYTES).toBe(512 * 1024 * 1024);
  });

  test("a footprint between VRAM and combined memory fits with offload and names the spill", () => {
    const verdict = computePreflight(
      baseInput({
        variant: { id: "model.gguf", format: "gguf", sizeBytes: 20 * GIB },
        hardware: { vramBytes: 8 * GIB, freeRamBytes: 32 * GIB },
      }),
    );
    expect(verdict.sufficiency).toBe("fits_with_offload");
    expect(verdict.spillBytes).toBe(12 * GIB);
  });

  test("unknown hardware yields unknown sufficiency and never blocks by itself", () => {
    const verdict = computePreflight(baseInput({ hardware: null }));
    expect(verdict.sufficiency).toBe("unknown");
    expect(verdict.hardwareKnown).toBe(false);
    expect(verdict.footprintMinBytes).toBe(8 * GIB);
    expect(verdict.footprintMaxBytes).toBeNull();
    expect(verdict.footprintKnown).toBe(false);
    expect(verdict.evidence).toContain("unknown-hardware");
    expect(verdict.evidence).toContain("weights-only-lower-bound");

    const partial = computePreflight(baseInput({ hardware: { vramBytes: 24 * GIB } }));
    expect(partial.sufficiency).toBe("unknown");
    expect(partial.hardwareKnown).toBe(false);
    expect(partial.spillBytes).toBeUndefined();
  });

  test("unknown weights leave the footprint and storage wholly unknown", () => {
    const verdict = computePreflight(baseInput({ variant: null }));
    expect(verdict.storageBytes).toBeUndefined();
    expect(verdict.footprintMinBytes).toBeUndefined();
    expect(verdict.footprintMaxBytes).toBeUndefined();
    expect(verdict.footprintKnown).toBe(false);
    expect(verdict.sufficiency).toBe("unknown");
    expect(verdict.evidence).toContain("footprint:unknown");
  });
});

describe("computePreflight disk and import storage", () => {
  test("storage larger than the measured free space is insufficient_disk", () => {
    const verdict = computePreflight(
      baseInput({
        variant: { id: "model.gguf", format: "gguf", sizeBytes: 10 * GIB },
        hardware: { vramBytes: 64 * GIB, freeRamBytes: 64 * GIB },
        diskFreeBytes: 5 * GIB,
      }),
    );
    expect(verdict.sufficiency).toBe("insufficient_disk");
    expect(verdict.diskFreeBytes).toBe(5 * GIB);
    expect(verdict.evidence).toContain("insufficient-disk-for-storage");
  });

  test("an import hint replaces download storage with the measured added bytes", () => {
    const hint: PreflightImportHint = {
      sourceEngine: "ollama",
      digest: "d".repeat(64),
      addedBytes: 0,
      crossFilesystem: false,
    };
    const verdict = computePreflight(
      baseInput({
        variant: { id: "model.gguf", format: "gguf", sizeBytes: 10 * GIB },
        hardware: { vramBytes: 64 * GIB, freeRamBytes: 64 * GIB },
        diskFreeBytes: 5 * GIB,
        importHint: hint,
      }),
    );
    expect(verdict.sufficiency).toBe("fits_gpu");
    expect(verdict.storageBytes).toBe(0);
    expect(verdict.import).toEqual(hint);
    expect(verdict.evidence).toContain("local-import:ollama:added-bytes:0");

    const copied = computePreflight(
      baseInput({
        variant: { id: "model.gguf", format: "gguf", sizeBytes: 10 * GIB },
        hardware: { vramBytes: 64 * GIB, freeRamBytes: 64 * GIB },
        diskFreeBytes: 5 * GIB,
        importHint: { ...hint, addedBytes: 10 * GIB, crossFilesystem: true },
      }),
    );
    expect(copied.sufficiency).toBe("insufficient_disk");
    expect(copied.evidence).toContain("import-cross-filesystem-copy");
  });
});

describe("computePreflight engine support", () => {
  test("a format no matrix serves is unsupported_format, as is an unknown format", () => {
    const noMatrix = computePreflight(baseInput({ engines: [vllmMatrix] }));
    expect(noMatrix.sufficiency).toBe("unsupported_format");
    expect(noMatrix.servingEngines).toEqual([]);

    const unknownFormat = computePreflight(
      baseInput({
        resolution: fakeResolution({}),
        variant: { id: "model" },
      }),
    );
    expect(unknownFormat.sufficiency).toBe("unsupported_format");
    expect(unknownFormat.evidence).toContain("format:unknown");
  });

  test("a served format with no available engine is engine_missing with the reason named", () => {
    const missingDetection = computePreflight(baseInput({ detections: [] }));
    expect(missingDetection.sufficiency).toBe("engine_missing");
    expect(missingDetection.servingEngines).toEqual([
      { engine: "ollama", available: false, reason: "not-installed" },
    ]);

    const unavailable = computePreflight(
      baseInput({
        detections: [{ engine: "ollama", available: false, reason: "binary-missing" }],
      }),
    );
    expect(unavailable.sufficiency).toBe("engine_missing");
    expect(unavailable.servingEngines).toEqual([
      { engine: "ollama", available: false, reason: "binary-missing" },
    ]);
  });
});

describe("beyond-trained context", () => {
  const resolution = fakeResolution({ format: "gguf", trainedMaxContext: 32768 });

  test("contextRefusal gates beyond-trained choices behind the experimental flag", () => {
    expect(contextRefusal(resolution, 65536, false)).toBe("beyond-trained");
    expect(contextRefusal(resolution, 65536, undefined)).toBe("beyond-trained");
    expect(contextRefusal(resolution, 65536, true)).toBeNull();
    expect(contextRefusal(resolution, 32768, false)).toBeNull();
    expect(contextRefusal(resolution, undefined, false)).toBeNull();
    expect(contextRefusal(fakeResolution({ format: "gguf" }), 65536, false)).toBeNull();
  });

  test("the verdict labels beyond-trained choices while sufficiency stays computed", () => {
    const refused = computePreflight(baseInput({ resolution, contextLength: 65536 }));
    expect(refused.sufficiency).toBe("fits_gpu");
    expect(refused.evidence).toContain("beyond-trained-context-requires-experimental");

    const experimental = computePreflight(
      baseInput({ resolution, contextLength: 65536, experimentalContext: true }),
    );
    expect(experimental.evidence).toContain("context-beyond-trained-experimental");
    expect(experimental.experimentalContext).toBe(true);
  });
});
