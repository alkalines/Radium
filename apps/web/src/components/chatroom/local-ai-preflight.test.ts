import { describe, expect, test } from "bun:test";
import type {
  LocalAiEngineReport,
  LocalAiModelReport,
  LocalAiOperationReport,
  LocalAiReport,
  LocalAiPreflight,
  LocalAiResolution,
} from "contracts/local-ai/contract";

import {
  authorForUpstream,
  backendChoiceSuffix,
  backendFormatSupport,
  backendChipsFor,
  backendChipsForGroup,
  backendListEntries,
  deviceVramInUse,
  showInstallFor,
  concurrencyCue,
  configFieldsFor,
  defaultPullEngine,
  describeLocalAiError,
  candidateFitText,
  modelFootprint,
  catalogueMatchesQuery,
  effectiveContextFor,
  effectiveKvCacheDtype,
  effectiveModelFacts,
  engineLoadCandidates,
  estimateFootprint,
  evidenceLabel,
  fitBreakdownLine,
  fitMeterValueText,
  footprintFitLine,
  groupBackendEntries,
  installHintFor,
  installMayNeedSudo,
  extensibleKvCacheHint,
  invalidParserHint,
  kvCacheSpaceHint,
  loadFit,
  endpointIsLoopback,
  engineStatus,
  formatBytes,
  formatContextLength,
  formatIdleSpan,
  groupModelInstances,
  hipfireIdleCue,
  hipfireTagDefaultContextLength,
  isRegisterable,
  latestPreflight,
  latestResolution,
  migrateLaunchSwitches,
  modelSlugFor,
  modelsRepresentSameWeights,
  modelStatus,
  normalizeKvCacheDtype,
  normalizeKvCacheDtypeFor,
  operationCoveredByModelRow,
  operationStatus,
  preflightNeedsPullAnyway,
  LOCAL_AI_PROVIDER_SLUG,
  primaryInstanceForGroup,
  pullFormatBlock,
  registrationSlugFor,
  showUninstallFor,
  servingBackendNames,
  sizingContextFor,
  sizingTrainedContextFor,
  slugifyModelId,
  sufficiencyLabel,
  trustRemoteCodeHint,
  unavailableReasonLabel,
  variantSupportText,
  vramPressure,
} from "./local-ai-preflight";

describe("formatBytes", () => {
  test("labels unknown sizes instead of inventing a number", () => {
    expect(formatBytes(undefined)).toBe("Unknown size");
    expect(formatBytes(null)).toBe("Unknown size");
    expect(formatBytes(Number.NaN)).toBe("Unknown size");
    expect(formatBytes(-1)).toBe("Unknown size");
  });
  test("formats exact bytes and one-decimal units", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1023)).toBe("1023 B");
    expect(formatBytes(1024)).toBe("1.0 KiB");
    expect(formatBytes(1536)).toBe("1.5 KiB");
    expect(formatBytes(1_073_741_824)).toBe("1.0 GiB");
    expect(formatBytes(12_884_901_888)).toBe("12.0 GiB");
  });
});

describe("formatContextLength", () => {
  test("groups tokens and labels unknowns", () => {
    expect(formatContextLength(8192)).toBe("8,192 tokens");
    expect(formatContextLength(undefined)).toBe("unknown context");
    expect(formatContextLength(null)).toBe("unknown context");
  });
});

describe("slug recipes", () => {
  test("slugifies upstream ids deterministically, variants included", () => {
    expect(slugifyModelId("Qwen/Qwen2.5-Coder:Q4_K_M")).toBe("qwen-qwen2-5-coder-q4-k-m");
    expect(slugifyModelId("  Weird__Name!! ")).toBe("weird-name");
    expect(slugifyModelId("ai/llama3.2")).toBe("ai-llama3-2");
    expect(slugifyModelId("!!!")).toBe("model");
    expect(slugifyModelId("")).toBe("model");
  });
  test("modelSlugFor prefers the upstream id over the display name", () => {
    expect(modelSlugFor("owner/repo:Q8_0", "Pretty Name")).toBe("owner-repo-q8-0");
    expect(modelSlugFor("", "Pretty Name")).toBe("pretty-name");
  });
  test("every local registration targets the one workspace Radium Local AI provider slug", () => {
    expect(LOCAL_AI_PROVIDER_SLUG).toBe("radium-local-ai");
  });
  test("authors follow the upstream owner segment, else Radium Local AI", () => {
    expect(authorForUpstream("Qwen/Qwen2.5-7B")).toEqual({
      name: "Qwen",
      slug: "qwen",
    });
    expect(authorForUpstream("llama3.2")).toEqual({
      name: "Radium Local AI",
      slug: "radium-local-ai",
    });
    expect(authorForUpstream("nanbeige/nanbeige4.3-3b:Testing3")).toEqual({
      name: "nanbeige",
      slug: "nanbeige",
    });
  });
  test("registrationSlugFor derives the catalogue slug from the registered ID", () => {
    expect(registrationSlugFor("nanbeige/nanbeige4.3-3b:Testing3")).toBe(
      "nanbeige-nanbeige4-3-3b-testing3",
    );
    expect(registrationSlugFor("my custom model")).toBe("my-custom-model");
    // The base registration and its flavor are distinct catalogue models.
    expect(registrationSlugFor("nanbeige/nanbeige4.3-3b")).not.toBe(
      registrationSlugFor("nanbeige/nanbeige4.3-3b:Testing3"),
    );
  });
});

describe("sufficiency labels", () => {
  test("every enum has its plain label", () => {
    expect(sufficiencyLabel("fits_gpu")).toBe("Fits GPU");
    expect(sufficiencyLabel("fits_with_offload")).toBe("Fits with RAM offload");
    expect(sufficiencyLabel("insufficient_memory")).toBe("Not enough memory");
    expect(sufficiencyLabel("insufficient_disk")).toBe("Not enough disk");
    expect(sufficiencyLabel("engine_missing")).toBe("Engine missing");
    expect(sufficiencyLabel("unsupported_format")).toBe("Unsupported format");
    expect(sufficiencyLabel("unknown")).toBe("Unknown hardware");
  });
  test("only hard insufficiencies need pull-anyway confirmation", () => {
    const verdict = (sufficiency: LocalAiPreflight["sufficiency"]) =>
      ({
        reference: "hf.co/owner/repo",
        servingEngines: [],
        footprintKnown: false,
        hardwareKnown: true,
        sufficiency,
        evidence: [],
      }) satisfies LocalAiPreflight;
    expect(preflightNeedsPullAnyway(verdict("insufficient_memory"))).toBe(true);
    expect(preflightNeedsPullAnyway(verdict("insufficient_disk"))).toBe(true);
    expect(preflightNeedsPullAnyway(verdict("engine_missing"))).toBe(true);
    // An unsupported format is blocked outright instead: no confirmation makes a backend
    // serve a format outside its matrix.
    expect(preflightNeedsPullAnyway(verdict("unsupported_format"))).toBe(false);
    expect(preflightNeedsPullAnyway(verdict("fits_gpu"))).toBe(false);
    expect(preflightNeedsPullAnyway(verdict("fits_with_offload"))).toBe(false);
    expect(preflightNeedsPullAnyway(verdict("unknown"))).toBe(false);
  });
});

describe("pull format support", () => {
  const engineReport = (
    engine: LocalAiEngineReport["engine"],
    formats?: string[],
    available = true,
  ): LocalAiEngineReport => ({
    engine,
    available,
    ...(formats === undefined ? {} : { formats }),
  });
  const engines: LocalAiEngineReport[] = [
    engineReport("docker-model-runner", ["gguf", "safetensors"]),
    engineReport("vllm-docker", ["safetensors", "safetensors-awq"]),
    engineReport("ollama", ["gguf"]),
    engineReport("hipfire", ["hipfire"]),
    engineReport("custom-image", ["custom"]),
  ];
  const verdict = (over: Partial<LocalAiPreflight>): LocalAiPreflight => ({
    reference: "hf.co/owner/repo",
    servingEngines: [
      { engine: "docker-model-runner", available: true },
      { engine: "ollama", available: true },
    ],
    footprintKnown: false,
    hardwareKnown: true,
    sufficiency: "fits_gpu",
    evidence: [],
    ...over,
  });

  test("a GGUF variant names Docker Model Runner and Ollama, not Hipfire or vLLM", () => {
    expect(servingBackendNames("gguf", engines)).toEqual(["Docker Model Runner", "Ollama"]);
    expect(variantSupportText("gguf", engines)).toBe("Serves on Docker Model Runner, Ollama");
    expect(backendFormatSupport(engines[3]!, "gguf")).toBe("cannot-serve");
    expect(backendChoiceSuffix(engines[3]!, "gguf")).toBe(" — can't serve gguf");
    expect(backendChoiceSuffix(engines[0]!, "gguf")).toBe(" — serves gguf");
  });

  test("unknown formats and unreported lists claim nothing", () => {
    const unreported = [engineReport("docker-model-runner"), engineReport("ollama", [])];
    expect(backendFormatSupport(engines[0]!, undefined)).toBe("unknown");
    expect(backendFormatSupport(unreported[0]!, "gguf")).toBe("unknown");
    expect(backendFormatSupport(unreported[1]!, "gguf")).toBe("unknown");
    expect(variantSupportText(undefined, engines)).toBeNull();
    expect(variantSupportText("gguf", unreported)).toBeNull();
    expect(backendChoiceSuffix(engines[0]!, undefined)).toBe("");
  });

  test("a format no reported backend serves says so", () => {
    expect(variantSupportText("hipfire", engines)).toBe("Serves on Hipfire");
    expect(variantSupportText("onnx", engines)).toBe("No backend here serves onnx");
  });

  test("Hipfire with a GGUF file is blocked with its registry-only reason", () => {
    const block = pullFormatBlock({ engine: "hipfire", format: "gguf", engines, verdicts: [] });
    expect(block).toContain("Hipfire can't serve gguf models");
    expect(block).toContain("only its own registry models");
    expect(block).toContain("never converts GGUF or safetensors weights");
    expect(block).toContain("Pull this with Docker Model Runner, Ollama instead");
  });

  test("a serving backend and an unknown format are never blocked", () => {
    expect(pullFormatBlock({ engine: "ollama", format: "gguf", engines, verdicts: [] })).toBeNull();
    expect(
      pullFormatBlock({ engine: "hipfire", format: undefined, engines, verdicts: [] }),
    ).toBeNull();
    const unreported = [engineReport("hipfire")];
    expect(
      pullFormatBlock({ engine: "hipfire", format: "gguf", engines: unreported, verdicts: [] }),
    ).toBeNull();
  });

  test("a verdict naming other serving engines blocks the chosen backend, per Worker", () => {
    expect(
      pullFormatBlock({
        engine: "hipfire",
        format: undefined,
        engines: [engineReport("hipfire")],
        verdicts: [{ workerName: "Desk", preflight: verdict({}) }],
      }),
    ).toBe(
      "Hipfire is not a serving backend for this format on Desk — its verdict names Docker Model Runner, Ollama.",
    );
    expect(
      pullFormatBlock({
        engine: "ollama",
        format: undefined,
        engines: [engineReport("ollama")],
        verdicts: [{ workerName: "Desk", preflight: verdict({}) }],
      }),
    ).toBeNull();
  });

  test("an unsupported-format verdict blocks only for a known format", () => {
    const unsupported = verdict({ sufficiency: "unsupported_format", servingEngines: [] });
    expect(
      pullFormatBlock({
        engine: "ollama",
        format: "onnx",
        engines: [engineReport("ollama")],
        verdicts: [{ workerName: "Desk", preflight: unsupported }],
      }),
    ).toBe("No backend on Desk serves onnx models.");
    // A bare engine tag has no format evidence: the same verdict must not block it.
    expect(
      pullFormatBlock({
        engine: "ollama",
        format: undefined,
        engines: [engineReport("ollama")],
        verdicts: [{ workerName: "Desk", preflight: unsupported }],
      }),
    ).toBeNull();
  });

  test("the default backend prefers an available serving backend, DMR first among them", () => {
    expect(defaultPullEngine(engines, "gguf")).toBe("docker-model-runner");
    const noDmr = engines.map((entry) =>
      entry.engine === "docker-model-runner" ? { ...entry, available: false } : entry,
    );
    expect(defaultPullEngine(noDmr, "gguf")).toBe("ollama");
    expect(defaultPullEngine(noDmr, "safetensors-awq")).toBe("vllm-docker");
    // Unknown format keeps the previous preference; nothing available resolves null.
    expect(defaultPullEngine(noDmr, undefined)).toBe("vllm-docker");
    expect(
      defaultPullEngine(
        engines.map((entry) => ({ ...entry, available: false })),
        "gguf",
      ),
    ).toBeNull();
    expect(defaultPullEngine([], "gguf")).toBeNull();
  });
});

describe("catalogue search", () => {
  const entry = ["qwen3.5:9b", "qwen3.5-9b.mq4", "mq4", undefined];
  test("empty and whitespace queries match everything", () => {
    expect(catalogueMatchesQuery("", entry)).toBe(true);
    expect(catalogueMatchesQuery("   ", entry)).toBe(true);
    expect(catalogueMatchesQuery("  ", [])).toBe(true);
  });
  test("matches case-insensitively across tag, file, and quant texts", () => {
    expect(catalogueMatchesQuery("QWEN3.5:9B", entry)).toBe(true);
    expect(catalogueMatchesQuery("mq4", entry)).toBe(true);
    expect(catalogueMatchesQuery("bonsai", entry)).toBe(false);
  });
  test("every term must match some text", () => {
    expect(catalogueMatchesQuery("qwen mq4", entry)).toBe(true);
    expect(catalogueMatchesQuery("qwen draft", entry)).toBe(false);
    expect(catalogueMatchesQuery("9b mq4", ["bonsai:27b-tq2", "tq2"])).toBe(false);
  });
});

describe("status mapping", () => {
  test("models map loaded/pulling/failed/unknown honestly", () => {
    expect(modelStatus("loaded")).toEqual({ state: "succeeded", label: "Loaded" });
    expect(modelStatus("pulling")).toEqual({ state: "executing", label: "Pulling" });
    expect(modelStatus("starting")).toEqual({ state: "executing", label: "Starting" });
    expect(modelStatus("failed")).toEqual({ state: "failed", label: "Failed" });
    expect(modelStatus("unloaded")).toEqual({ state: "idle", label: "Unloaded" });
    expect(modelStatus("stopped")).toEqual({ state: "idle", label: "Stopped" });
    expect(modelStatus("unknown")).toEqual({ state: "idle", label: "Unknown" });
  });
  test("engines read available ready and unavailable idle", () => {
    expect(engineStatus(true)).toEqual({ state: "succeeded", label: "Available" });
    expect(engineStatus(false)).toEqual({ state: "idle", label: "Unavailable" });
  });
  test("operations keep pull progress executable and terminals still", () => {
    expect(operationStatus({ clientId: "c1", kind: "pull", state: "running" })).toEqual({
      state: "executing",
      label: "Pulling",
    });
    expect(operationStatus({ clientId: "c2", kind: "load", state: "running" })).toEqual({
      state: "executing",
      label: "Running",
    });
    expect(operationStatus({ clientId: "c3", kind: "pull", state: "pending" })).toEqual({
      state: "queued",
      label: "Queued",
    });
    expect(operationStatus({ clientId: "c4", kind: "pull", state: "succeeded" })).toEqual({
      state: "succeeded",
      label: "Done",
    });
    expect(operationStatus({ clientId: "c5", kind: "pull", state: "failed" })).toEqual({
      state: "failed",
      label: "Failed",
    });
  });
});

describe("endpoint and registration helpers", () => {
  test("loopback detection accepts loopback hosts only", () => {
    expect(endpointIsLoopback("http://127.0.0.1:11434/v1")).toBe(true);
    expect(endpointIsLoopback("http://localhost:8080")).toBe(true);
    expect(endpointIsLoopback("http://0.0.0.0:8080")).toBe(false);
    expect(endpointIsLoopback("http://192.168.1.20:8080")).toBe(false);
    expect(endpointIsLoopback("not a url")).toBe(false);
  });
  test("only chat models on openai-compatible endpoints register", () => {
    const model = {
      engine: "ollama",
      modelId: "llama3.2",
      capabilities: ["chat"],
      capabilitiesKnown: true,
      state: "loaded",
      endpoint: { url: "http://127.0.0.1:11434/v1", kind: "openai-compatible" },
    } satisfies LocalAiModelReport;
    expect(isRegisterable(model)).toBe(true);
    expect(isRegisterable({ ...model, capabilities: ["ocr"] })).toBe(false);
    expect(isRegisterable({ ...model, endpoint: undefined })).toBe(false);
    expect(
      isRegisterable(
        { ...model, endpoint: undefined },
        {
          engine: "ollama",
          available: true,
          endpoint: { url: "http://127.0.0.1:11434/v1", kind: "openai-compatible" },
        },
      ),
    ).toBe(true);
    expect(
      isRegisterable(
        {
          ...model,
          endpoint: { url: "http://127.0.0.1:9000", kind: "custom" },
        },
        {
          engine: "ollama",
          available: true,
          endpoint: { url: "http://127.0.0.1:11434/v1", kind: "openai-compatible" },
        },
      ),
    ).toBe(false);
  });
  test("effective context prefers endpoint, then model, then trained maximum", () => {
    const model = {
      engine: "ollama",
      modelId: "llama3.2",
      capabilities: ["chat"],
      capabilitiesKnown: true,
      state: "loaded",
      contextLength: 8192,
      trainedMaxContext: 131072,
    } satisfies LocalAiModelReport;
    expect(
      effectiveContextFor(model, {
        url: "http://127.0.0.1:11434/v1",
        kind: "openai-compatible",
        contextLength: 4096,
      }),
    ).toBe(4096);
    expect(effectiveContextFor(model)).toBe(8192);
    expect(effectiveContextFor({ ...model, contextLength: undefined })).toBe(131072);
    expect(
      effectiveContextFor({ ...model, contextLength: undefined, trainedMaxContext: undefined }),
    ).toBe(0);
  });
});

describe("matching reported results to commands", () => {
  const resolution = (clientId: string, reference: string): LocalAiResolution => ({
    clientId,
    reference,
    source: "huggingface",
    gated: "public",
    variants: [],
  });
  test("clientId echoes win, then latest reference wins", () => {
    const entries = [resolution("a", "hf.co/o/r"), resolution("b", "hf.co/o/r")];
    expect(latestResolution(entries, "a", "hf.co/o/r")?.clientId).toBe("a");
    expect(latestResolution(entries, "missing", "hf.co/o/r")?.clientId).toBe("b");
    expect(latestResolution(entries, null, "hf.co/other/repo")).toBeNull();
    expect(latestResolution(entries, null, "  ")).toBeNull();
  });
  test("preflights must match the requested context", () => {
    const preflight = (contextLength: number): LocalAiPreflight => ({
      reference: "hf.co/o/r",
      contextLength,
      servingEngines: [],
      footprintKnown: false,
      hardwareKnown: true,
      sufficiency: "fits_gpu",
      evidence: [],
    });
    const entries = [preflight(8192), preflight(131072)];
    expect(
      latestPreflight(entries, { clientId: null, reference: "hf.co/o/r" })?.contextLength,
    ).toBe(131072);
    expect(
      latestPreflight(entries, { clientId: null, reference: "hf.co/o/r", contextLength: 8192 })
        ?.contextLength,
    ).toBe(8192);
    expect(
      latestPreflight(entries, { clientId: null, reference: "hf.co/o/r", contextLength: 4096 }),
    ).toBeNull();
  });
});

describe("footprint estimate", () => {
  const kv = { layers: 12, kvHeads: 10, headDim: 128 };

  test("unknown weights stay unknown; missing KV stays a weights-only lower bound", () => {
    expect(estimateFootprint({})).toEqual({ maxBytes: null, known: false });
    expect(estimateFootprint({ weightsBytes: 1000 })).toEqual({
      minBytes: 1000,
      maxBytes: null,
      known: false,
      weightsBytes: 1000,
    });
    expect(estimateFootprint({ weightsBytes: 1000, kv, contextLength: 0 }).known).toBe(false);
  });

  test("the sizing context falls back chosen, then served, then trained maximum", () => {
    expect(
      sizingContextFor({
        chosenContextLength: 8192,
        servedContextLength: 4096,
        trainedMaxContext: 131072,
      }),
    ).toBe(8192);
    // No context knob (Docker Model Runner): the served context sizes the estimate.
    expect(sizingContextFor({ servedContextLength: 4096, trainedMaxContext: 131072 })).toBe(4096);
    // Nothing served reported: the trained maximum sizes it, labelled by the breakdown.
    expect(sizingContextFor({ trainedMaxContext: 131072 })).toBe(131072);
    expect(sizingContextFor({})).toBeUndefined();
    expect(sizingContextFor({ chosenContextLength: 0, servedContextLength: 2048 })).toBe(2048);
  });

  test("KV term sizes at the chosen context and dtype (mirrors the Worker formula)", () => {
    // 8k tokens: 8192 * 12 * 10 * 128 * 2 (K and V) * 2 (fp16) bytes = 480 MiB of KV.
    const at8k = estimateFootprint({ weightsBytes: 1000, kv, contextLength: 8192 });
    expect(at8k.kvBytes).toBe(480 * 1024 * 1024);
    expect(at8k.known).toBe(true);
    expect(at8k.minBytes).toBe(1000 + 480 * 1024 * 1024);
    expect(at8k.maxBytes).toBe(Math.ceil(at8k.minBytes! * 1.15) + 512 * 1024 * 1024);
    // fp8 halves the KV term.
    const fp8 = estimateFootprint({
      weightsBytes: 1000,
      kv,
      contextLength: 8192,
      kvCacheDtype: "fp8",
    });
    expect(fp8.kvBytes).toBe(240 * 1024 * 1024);
    // The explicit fp8 variants size identically; legacy GGUF quant names never shrink the term.
    expect(
      estimateFootprint({ weightsBytes: 1000, kv, contextLength: 8192, kvCacheDtype: "fp8_e4m3" })
        .kvBytes,
    ).toBe(240 * 1024 * 1024);
    expect(
      estimateFootprint({ weightsBytes: 1000, kv, contextLength: 8192, kvCacheDtype: "q4_0" })
        .kvBytes,
    ).toBe(480 * 1024 * 1024);
    // Hipfire's 8-bit KV (Q8_0 groups: 34 bytes per 32 elements) sizes at 34/32 bytes:
    // 8192 * 12 * 10 * 128 * 2 * 34/32 = 255 MiB, between fp8 and fp16.
    expect(
      estimateFootprint({ weightsBytes: 1000, kv, contextLength: 8192, kvCacheDtype: "q8" })
        .kvBytes,
    ).toBe(255 * 1024 * 1024);
    // Hipfire's packed-bit presets seed a split pair (packed K beside Q8 V), so they size
    // with four scale bytes per packed head,
    // and a daemon-reported split pair (`fwht2+q8`) sizes identically.
    expect(
      estimateFootprint({ weightsBytes: 1000, kv, contextLength: 8192, kvCacheDtype: "fwht4" })
        .kvBytes,
    ).toBe(200_540_160);
    expect(
      estimateFootprint({ weightsBytes: 1000, kv, contextLength: 8192, kvCacheDtype: "fwht2" })
        .kvBytes,
    ).toBe(169_082_880);
    expect(
      estimateFootprint({
        weightsBytes: 1000,
        kv,
        contextLength: 8192,
        kvCacheDtype: "fwht2+q8",
      }).kvBytes,
    ).toBe(169_082_880);
    // A measured footprint replaces the weights term and drops the overhead multiplier:
    // the basis is the measured total + one request's KV + the fixed margin only.
    const measured = estimateFootprint({
      weightsBytes: 1000,
      measuredFootprintBytes: 10_000,
      kv,
      contextLength: 8192,
      kvCacheDtype: "fp8",
    });
    expect(measured.minBytes).toBe(10_000 + 240 * 1024 * 1024);
    expect(measured.maxBytes).toBe(10_000 + 240 * 1024 * 1024 + 512 * 1024 * 1024);
    // The band carries its terms and sizing context so the fit can label them.
    expect(at8k).toMatchObject({ weightsBytes: 1000, contextLength: 8192 });
  });

  test("a weights-only fit keeps its honest at-least bar and breakdown", () => {
    const gib = 1024 * 1024 * 1024;
    // A Docker Model Runner safetensors model pulled outside Radium: weights known, no KV
    // evidence and no served context — the estimate is a lower bound, never a measurement.
    const fit = loadFit({
      estimate: estimateFootprint({ weightsBytes: 5 * gib }),
      hardware: { vramBytes: 16 * gib },
      distribution: { method: "single", gpuIndexes: [] },
    });
    expect(fit).toMatchObject({
      verdict: "fits",
      known: false,
      weightsBytes: 5 * gib,
      basisBytes: 5 * gib,
      selectedVramBytes: 16 * gib,
    });
    expect(fit.headline).toContain("at least 5.0 GiB");
    expect(fitMeterValueText(fit)).toBe("at least 5.0 GiB of 16.0 GiB VRAM");
    expect(fitBreakdownLine(fit)).toBe("Weights only — KV evidence unknown");
  });

  test("a KV-sized fit labels its bar approximate and names weights, KV, and context", () => {
    const gib = 1024 * 1024 * 1024;
    const estimate = estimateFootprint({
      weightsBytes: 1000,
      kv,
      contextLength: sizingContextFor({ trainedMaxContext: 8192 }),
    });
    const fit = loadFit({
      estimate,
      hardware: { vramBytes: 16 * gib },
      distribution: { method: "single", gpuIndexes: [] },
    });
    expect(fit).toMatchObject({
      known: true,
      kvBytes: 480 * 1024 * 1024,
      sizingContextLength: 8192,
    });
    expect(fitMeterValueText(fit)).toBe(
      `~${formatBytes(estimate.maxBytes ?? 0)} of ${formatBytes(16 * gib)} VRAM`,
    );
    expect(fitBreakdownLine(fit)).toBe(
      "Weights 1000 B · KV 480.0 MiB at 8,192 tokens · overhead included",
    );
    expect(fitMeterValueText({ ...fit, selectedVramBytes: undefined })).toBeNull();
  });

  test("fit line names GPU fit, spill, and combined-memory shortfall", () => {
    const small = estimateFootprint({ weightsBytes: 1000 });
    expect(footprintFitLine(small, { vramBytes: 24_000 })).toContain("fits this GPU");
    const big = estimateFootprint({
      weightsBytes: 1000,
      kv: { layers: 100, kvHeads: 100, headDim: 100 },
      contextLength: 100_000,
    });
    expect(footprintFitLine(big, { vramBytes: 1000, freeRamBytes: 500_000_000_000 })).toContain(
      "spill from VRAM",
    );
    expect(footprintFitLine(big, { vramBytes: 1000, freeRamBytes: 1000 })).toContain(
      "exceeds VRAM + free RAM",
    );
    expect(footprintFitLine(big, undefined)).toContain("estimated footprint");
  });

  test("hipfire sizes at its tag-family default context and 8-bit KV by default", () => {
    // Hipfire itself lowers a 262,144-token default for the Qwen3.5/3.6/3.8 tag
    // families (1,048,576 for DeepSeek-V4-Flash, 131,072 for Muse Glimmer): sizing a
    // blanket 32,768 understates the KV it allocates roughly eightfold, while a
    // smaller trained maximum still caps the default.
    expect(hipfireTagDefaultContextLength("qwen3.5:9b")).toBe(262144);
    expect(hipfireTagDefaultContextLength("qwen3.6-35b-a3b.mq4p")).toBe(262144);
    expect(hipfireTagDefaultContextLength("deepseek-v4-flash")).toBe(1048576);
    expect(hipfireTagDefaultContextLength("muse-glimmer:fast")).toBe(131072);
    expect(hipfireTagDefaultContextLength("qwen3.5:9b-draft")).toBe(32768);
    expect(hipfireTagDefaultContextLength("bonsai:27b-tq2")).toBe(32768);
    expect(hipfireTagDefaultContextLength(undefined)).toBe(32768);
    expect(sizingTrainedContextFor("hipfire", 262144, "qwen3.5:9b")).toBe(262144);
    expect(sizingTrainedContextFor("hipfire", 8192, "qwen3.5:9b")).toBe(8192);
    expect(sizingTrainedContextFor("hipfire", undefined, "qwen3.5:9b")).toBe(262144);
    expect(sizingTrainedContextFor("hipfire", 262144)).toBe(32768);
    expect(sizingTrainedContextFor("ollama", 262144)).toBe(262144);
    expect(
      sizingContextFor({
        servedContextLength: 16384,
        trainedMaxContext: sizingTrainedContextFor("hipfire", 262144, "qwen3.5:9b"),
      }),
    ).toBe(16384);
    // Precedence: saved choice, then daemon-reported mode, then Hipfire's q8 default.
    expect(effectiveKvCacheDtype("hipfire", "bf16", "q8")).toBe("bf16");
    expect(effectiveKvCacheDtype("hipfire", undefined, "fwht3")).toBe("fwht3");
    expect(effectiveKvCacheDtype("hipfire", undefined, undefined)).toBe("q8");
    expect(effectiveKvCacheDtype("ollama", undefined, undefined)).toBeUndefined();
    expect(effectiveKvCacheDtype("ollama", undefined, "q8")).toBe("q8");
  });

  test("Hipfire compares against unused device memory without adding shared RAM again", () => {
    const fit = loadFit({
      engine: "hipfire",
      estimate: { known: true, maxBytes: 7e9 },
      hardware: {
        vramBytes: 8e9,
        freeRamBytes: 20e9,
        devices: [{ index: 0, vramTotalBytes: 8e9, vramUsedBytes: 2e9 }],
      },
      distribution: { method: "single", gpuIndexes: [0] },
    });
    expect(fit.budgetBytes).toBe(6e9);
    expect(fit.verdict).toBe("shortfall");
    expect(fitMeterValueText(fit)).toContain("free VRAM");
  });

  test("Hipfire shows the KV calculation independently of device-wide usage", () => {
    const hardware = {
      vramBytes: 24e9,
      devices: [{ index: 0, vramTotalBytes: 24e9, vramUsedBytes: 13e9 }],
    };
    const distribution = { method: "single", gpuIndexes: [0] } as const;
    const model = {
      engine: "hipfire",
      weightsBytes: 7296132096,
      contextLength: 32768,
      kvCacheDtype: "fwht2+q8",
    } as const;
    const estimate = estimateFootprint({ ...model, kv: { layers: 8, kvHeads: 4, headDim: 256 } });
    const fit = loadFit({ engine: "hipfire", estimate, hardware, distribution });
    expect(fitBreakdownLine(fit)).toContain("10,880 B × 32,768 tokens = 340.0 MiB");
    expect(deviceVramInUse(hardware)).toBe(13e9);
    expect(deviceVramInUse({ ...hardware, vramBytes: 48e9 })).toBeUndefined();
    expect(
      loadFit({ engine: "hipfire", estimate: estimateFootprint(model), hardware, distribution })
        .verdict,
    ).toBe("unknown");
  });

  test("a running Hipfire model takes its context and layout from the daemon, not pending settings", () => {
    const model: LocalAiModelReport = {
      engine: "hipfire",
      modelId: "qwen3.5:9b",
      state: "loaded",
      capabilities: ["chat"],
      capabilitiesKnown: true,
      sizeBytes: 5e9,
      contextLength: 32768,
      kvCacheDtype: "fwht2+q8",
      kv: { layers: 8, kvHeads: 4, headDim: 256 },
    };
    const saved = { engine: "hipfire" as const, contextLength: 65536, kvCacheDtype: "bf16" };
    expect(modelFootprint(model, undefined, saved).kvBytes).toBe(340 * 1024 ** 2);
    expect(modelFootprint({ ...model, state: "unloaded" }, undefined, saved).kvBytes).toBe(
      2 * 1024 ** 3,
    );
    expect(effectiveKvCacheDtype("hipfire", "auto", "fp8")).toBe("fp8");
  });

  test("the hipfire idle cue names the mechanism, the saved value, and the off state", () => {
    expect(formatIdleSpan(45)).toBe("45s");
    expect(formatIdleSpan(300)).toBe("5 min");
    expect(formatIdleSpan(7200)).toBe("2 hr");
    const cue = (over: Parameters<typeof hipfireIdleCue>[0]) => hipfireIdleCue(over);
    expect(
      cue({
        engine: "hipfire",
        state: "loaded",
        engineAvailable: true,
        idleTimeoutSeconds: undefined,
      }),
    ).toContain("5 min idle by default");
    expect(
      cue({
        engine: "hipfire",
        state: "loaded",
        engineAvailable: true,
        idleTimeoutSeconds: 600,
      }),
    ).toContain("10 min idle (saved setting)");
    expect(
      cue({
        engine: "hipfire",
        state: "loaded",
        engineAvailable: true,
        idleTimeoutSeconds: 0,
      }),
    ).toContain("idle unload is off");
    // The daemon-up unloaded state its self-unload leaves behind still names the cause.
    expect(
      cue({
        engine: "hipfire",
        state: "unloaded",
        engineAvailable: true,
        idleTimeoutSeconds: undefined,
      }),
    ).not.toBeNull();
    expect(
      cue({
        engine: "hipfire",
        state: "unloaded",
        engineAvailable: false,
        idleTimeoutSeconds: undefined,
      }),
    ).toBeNull();
    expect(
      cue({
        engine: "ollama",
        state: "loaded",
        engineAvailable: true,
        idleTimeoutSeconds: undefined,
      }),
    ).toBeNull();
  });

  test("every fixed error code is described in plain language, never a bare token", () => {
    const codes = [
      "LOCAL_AI_UNSIGNED",
      "LOCAL_AI_FORBIDDEN",
      "LOCAL_AI_EXPIRED",
      "LOCAL_AI_REPLAYED",
      "LOCAL_AI_FAILED",
      "LOCAL_AI_ENGINE_UNAVAILABLE",
      "LOCAL_AI_UNSUPPORTED",
      "LOCAL_AI_VARIANT_MISSING",
      "LOCAL_AI_DOWNLOAD_FAILED",
      "LOCAL_AI_DISK_FULL",
      "LOCAL_AI_GATED",
      "LOCAL_AI_SUDO_REQUIRED",
    ];
    for (const code of codes) {
      const described = describeLocalAiError(code);
      expect(described.title.length).toBeGreaterThan(0);
      expect(described.title).not.toBe(code);
      expect(described.detail.length).toBeGreaterThan(20);
    }
    // The generic code honestly says no engine output was captured for the failure.
    expect(describeLocalAiError("LOCAL_AI_FAILED").detail).toContain("captured no engine output");
    // The sudo outcome names the wrong-password possibility, not only the no-password path.
    expect(describeLocalAiError("LOCAL_AI_SUDO_REQUIRED").detail).toContain("wrong password");
    expect(describeLocalAiError("LOCAL_AI_SUDO_REQUIRED").detail).toContain("never stored");
    expect(describeLocalAiError("LOCAL_AI_DISK_FULL").detail).toContain("Free space");
    expect(describeLocalAiError("LOCAL_AI_GATED").detail).toContain("machine");
    expect(describeLocalAiError("LOCAL_AI_UNSUPPORTED").detail).toContain("format");
    expect(unavailableReasonLabel("not-installed")).toBe("Not installed");
    expect(unavailableReasonLabel("docker-unavailable")).toBe("Docker unavailable");
    expect(unavailableReasonLabel("docker-permission-denied")).toBe("Docker needs sudo access");
    expect(unavailableReasonLabel(undefined)).toBe("Unavailable");
  });

  test("the sudo password is offered only where a privileged step can run", () => {
    expect(installMayNeedSudo("vllm-docker", "docker-unavailable")).toBe(true);
    expect(installMayNeedSudo("custom-image", undefined)).toBe(true);
    expect(installMayNeedSudo("docker-model-runner", "docker-unavailable")).toBe(true);
    expect(installMayNeedSudo("docker-model-runner", "service-unreachable")).toBe(false);
    expect(installMayNeedSudo("ollama", "not-installed")).toBe(false);
    expect(installMayNeedSudo("hipfire", "binary-missing")).toBe(false);
    // In Docker run mode both binary engines install like the Docker-backed engines.
    expect(installMayNeedSudo("ollama", "not-installed", "docker")).toBe(true);
    expect(installMayNeedSudo("hipfire", "binary-missing", "docker")).toBe(true);
    expect(installMayNeedSudo("ollama", "not-installed", "binary")).toBe(false);
  });

  test("install hints phrase instructions plainly", () => {
    expect(installHintFor("ollama", true, undefined)).toBeNull();
    expect(installHintFor("ollama", false, "not-installed")).toContain("no sudo needed");
    expect(installHintFor("ollama", false, "not-installed")).toContain("Default loads…");
    expect(installHintFor("docker-model-runner", false, "service-unreachable")).toContain(
      "Model Runner host access",
    );
    expect(installHintFor("hipfire", false, "binary-missing")).toContain("Hipfire");
    expect(installHintFor("hipfire", false, "binary-missing")).toContain("Default loads…");
    // Socket permission denied calls for Docker access, not another Docker install.
    const dockerHint = installHintFor("vllm-docker", false, "docker-permission-denied");
    expect(dockerHint).toContain("one-time sudo password to pull the image");
    expect(dockerHint).toContain("Settings → Workers for ongoing Docker access");
    expect(dockerHint).not.toContain("Install Docker on this machine");
    // With a stored credential that evidently did not work, the hint names it and its fix.
    const storedHint = installHintFor("vllm-docker", false, "docker-permission-denied", true);
    expect(storedHint).toContain("did not unlock it");
    expect(storedHint).toContain("Settings → Workers");
    expect(storedHint).not.toContain("Install with the sudo password");
  });

  test("only engines with a load-time context knob offer context", () => {
    expect(configFieldsFor["vllm-docker"].context).toBe(true);
    expect(configFieldsFor.ollama.context).toBe(true);
    // DMR configures a per-model context on both its backends (`_configure` context-size).
    expect(configFieldsFor["docker-model-runner"].context).toBe(true);
    // Hipfire sizes KV at serve start: a saved context rides `--max-seq` on the next
    // (re)start, and its KV precision rides `--kv-mode` the same way.
    expect(configFieldsFor.hipfire.context).toBe(true);
    expect(configFieldsFor.hipfire.kvCacheDtype).toBe(true);
    // Only Hipfire unloads idle models itself, so only it offers the idle-unload choice.
    expect(configFieldsFor.hipfire.idleTimeout).toBe(true);
    expect(configFieldsFor.ollama.idleTimeout).toBe(false);
    expect(configFieldsFor["vllm-docker"].idleTimeout).toBe(false);
    expect(configFieldsFor["docker-model-runner"].idleTimeout).toBe(false);
    expect(configFieldsFor["custom-image"].idleTimeout).toBe(false);
  });

  test("legacy KV dtype spellings normalize to values vLLM accepts", () => {
    expect(normalizeKvCacheDtype(undefined)).toBe("");
    expect(normalizeKvCacheDtype("auto")).toBe("");
    expect(normalizeKvCacheDtype("fp16")).toBe("float16");
    expect(normalizeKvCacheDtype("bf16")).toBe("bfloat16");
    expect(normalizeKvCacheDtype("q8_0")).toBe("fp8");
    expect(normalizeKvCacheDtype("q4_0")).toBe("fp8");
    expect(normalizeKvCacheDtype("fp8_e5m2")).toBe("fp8_e5m2");
    expect(normalizeKvCacheDtype("turboquant_k8v4")).toBe("");
    expect(normalizeKvCacheDtype("")).toBe("");
  });

  test("legacy KV spellings normalize to Hipfire's accepted values on Hipfire", () => {
    expect(normalizeKvCacheDtypeFor("hipfire", undefined)).toBe("");
    expect(normalizeKvCacheDtypeFor("hipfire", "auto")).toBe("");
    expect(normalizeKvCacheDtypeFor("hipfire", "fp16")).toBe("bf16");
    expect(normalizeKvCacheDtypeFor("hipfire", "q8_0")).toBe("q8");
    expect(normalizeKvCacheDtypeFor("hipfire", "int8")).toBe("q8");
    expect(normalizeKvCacheDtypeFor("hipfire", "asym3")).toBe("fwht3");
    expect(normalizeKvCacheDtypeFor("hipfire", "turbo")).toBe("fwht3");
    expect(normalizeKvCacheDtypeFor("hipfire", "turbo4")).toBe("fwht4");
    expect(normalizeKvCacheDtypeFor("hipfire", "q8")).toBe("q8");
    expect(normalizeKvCacheDtypeFor("hipfire", "float16")).toBe("");
    // Other engines keep the vLLM normalization through the same entry point.
    expect(normalizeKvCacheDtypeFor("vllm-docker", "fp16")).toBe("float16");
    expect(normalizeKvCacheDtypeFor("ollama", "q8_0")).toBe("fp8");
  });

  test("only vLLM (Docker) offers the trust-remote-code and explicit KV-size choices", () => {
    expect(configFieldsFor["vllm-docker"].kvCacheMemoryBytes).toBe(true);
    expect(configFieldsFor["docker-model-runner"].kvCacheMemoryBytes).toBe(false);
    expect(configFieldsFor["vllm-docker"].trustRemoteCode).toBe(true);
    expect(configFieldsFor["docker-model-runner"].trustRemoteCode).toBe(false);
    expect(configFieldsFor.ollama.trustRemoteCode).toBe(false);
    expect(configFieldsFor.hipfire.trustRemoteCode).toBe(false);
    expect(configFieldsFor["custom-image"].trustRemoteCode).toBe(false);
    expect(configFieldsFor["vllm-docker"].disableExtensibleKvCache).toBe(true);
    expect(configFieldsFor["vllm-docker"].enforceEager).toBe(true);
    expect(configFieldsFor["docker-model-runner"].disableExtensibleKvCache).toBe(false);
    expect(configFieldsFor["docker-model-runner"].enforceEager).toBe(false);
    expect(configFieldsFor.ollama.disableExtensibleKvCache).toBe(false);
    expect(configFieldsFor.ollama.enforceEager).toBe(false);
    expect(configFieldsFor.hipfire.disableExtensibleKvCache).toBe(false);
    expect(configFieldsFor.hipfire.enforceEager).toBe(false);
    expect(configFieldsFor["custom-image"].disableExtensibleKvCache).toBe(false);
    expect(configFieldsFor["custom-image"].enforceEager).toBe(false);
    expect(configFieldsFor["vllm-docker"].reasoningParser).toBe(true);
    expect(configFieldsFor["docker-model-runner"].reasoningParser).toBe(false);
    expect(configFieldsFor.ollama.reasoningParser).toBe(false);
    expect(configFieldsFor.hipfire.reasoningParser).toBe(false);
    expect(configFieldsFor["custom-image"].reasoningParser).toBe(false);
    expect(configFieldsFor["vllm-docker"].toolCallParser).toBe(true);
    expect(configFieldsFor["docker-model-runner"].toolCallParser).toBe(false);
    expect(configFieldsFor.ollama.toolCallParser).toBe(false);
    expect(configFieldsFor.hipfire.toolCallParser).toBe(false);
    expect(configFieldsFor["custom-image"].toolCallParser).toBe(false);
  });

  test("saved launch-switch flags migrate out of extra arguments into their switches", () => {
    // Absent fields read as the Radium defaults: classic KV sizing on, eager off.
    expect(migrateLaunchSwitches({})).toEqual({
      disableExtensibleKvCache: true,
      enforceEager: false,
      reasoningParser: undefined,
      toolCallParser: undefined,
      extraArgs: [],
    });
    // Hand-typed copies (the reported profile) open in their switches, stripped from extra args.
    expect(
      migrateLaunchSwitches({
        extraArgs: ["--enforce-eager", "--no-enable-extensible-kv-cache", "--max-num-seqs", "4"],
      }),
    ).toEqual({
      disableExtensibleKvCache: true,
      enforceEager: true,
      reasoningParser: undefined,
      toolCallParser: undefined,
      extraArgs: ["--max-num-seqs", "4"],
    });
    // Explicit saved choices win; a hand-typed positive extensible flag saves off too.
    expect(
      migrateLaunchSwitches({
        disableExtensibleKvCache: false,
        enforceEager: true,
        extraArgs: ["--enable-extensible-kv-cache"],
      }),
    ).toEqual({
      disableExtensibleKvCache: false,
      enforceEager: true,
      reasoningParser: undefined,
      toolCallParser: undefined,
      extraArgs: [],
    });
    // A hand-typed reasoning parser (pair or `=` form) migrates into the parser choice;
    // a saved field wins over the hand-typed copy.
    expect(
      migrateLaunchSwitches({ extraArgs: ["--reasoning-parser", "qwen3", "--max-num-seqs", "4"] }),
    ).toMatchObject({ reasoningParser: "qwen3", extraArgs: ["--max-num-seqs", "4"] });
    expect(migrateLaunchSwitches({ extraArgs: ["--reasoning-parser=deepseek_r1"] })).toMatchObject({
      reasoningParser: "deepseek_r1",
      extraArgs: [],
    });
    expect(
      migrateLaunchSwitches({
        reasoningParser: "granite",
        extraArgs: ["--reasoning-parser", "qwen3"],
      }),
    ).toMatchObject({ reasoningParser: "granite", extraArgs: [] });
    // A hand-typed tool-call parser migrates with its mandatory auto-tool-choice companion;
    // the companion alone (no parser) stays in Extra arguments, launching as hand-typed.
    expect(
      migrateLaunchSwitches({
        extraArgs: [
          "--enable-auto-tool-choice",
          "--tool-call-parser",
          "nanbeige",
          "--reasoning-parser",
          "nanbeige",
        ],
      }),
    ).toMatchObject({
      reasoningParser: "nanbeige",
      toolCallParser: "nanbeige",
      extraArgs: [],
    });
    expect(migrateLaunchSwitches({ extraArgs: ["--enable-auto-tool-choice"] })).toMatchObject({
      toolCallParser: undefined,
      extraArgs: ["--enable-auto-tool-choice"],
    });
    expect(
      migrateLaunchSwitches({
        toolCallParser: "hermes",
        extraArgs: ["--enable-auto-tool-choice", "--tool-call-parser=nanbeige"],
      }),
    ).toMatchObject({ toolCallParser: "hermes", extraArgs: [] });
    expect(migrateLaunchSwitches({ extraArgs: ["--enable-extensible-kv-cache"] })).toMatchObject({
      disableExtensibleKvCache: false,
      enforceEager: false,
    });
  });

  test("an invalid-parser refusal in engine output names the format substitutions", () => {
    expect(invalidParserHint(undefined)).toBeNull();
    expect(invalidParserHint(["Model loading took 2 GiB"])).toBeNull();
    const hint = invalidParserHint([
      "KeyError: 'invalid tool call parser: nanbeige (chose from { hermes, qwen3_xml })'",
    ]);
    expect(hint).toContain("deepseek_r1");
    expect(hint).toContain("qwen3_xml");
    expect(invalidParserHint(["invalid reasoning parser: nanbeige"])?.length).toBeGreaterThan(0);
  });

  test("a trust-remote-code refusal in engine output points at vLLM (Docker)", () => {
    expect(trustRemoteCodeHint(undefined)).toBeNull();
    expect(trustRemoteCodeHint(["unable to load runner: unknown architecture"])).toBeNull();
    const hint = trustRemoteCodeHint([
      "Please pass the argument `trust_remote_code=True` to allow custom code to be run.",
    ]);
    expect(hint).toContain("vLLM (Docker)");
    expect(hint).toContain("--trust-remote-code");
    expect(hint).toContain("enable Trust remote code");
    expect(hint).toContain("Docker Model Runner refuses");
  });

  test("a KV-cache-space refusal names vLLM's estimated fitting context as guidance", () => {
    expect(kvCacheSpaceHint(undefined)).toBeNull();
    expect(kvCacheSpaceHint(["ValueError: something else entirely"])).toBeNull();
    expect(kvCacheSpaceHint(["estimated maximum model length is 16992"])).toBeNull();
    const hint = kvCacheSpaceHint([
      "ValueError: To serve at least one request with the model's max seq len (99840), (8.38 GiB KV cache is needed, which is larger than the available KV cache memory (1.43 GiB). Based on the available memory, the estimated maximum model length is 16992. The KV cache gets what is left after the model and its activations within `gpu_memory_utilization`=0.95; increase it (with the extensible KV cache it defaults to 1.0) or decrease `max_model_len` or `max_num_seqs`.",
    ]);
    expect(hint).toContain("at most 16,992 tokens");
    expect(hint).toContain("context length");
    expect(hint).toContain("KV cache");
  });

  test("an extensible-cache zero-block refusal names the classic-cache remedy", () => {
    expect(extensibleKvCacheHint(undefined)).toBeNull();
    expect(extensibleKvCacheHint(["ValueError: something else entirely"])).toBeNull();
    expect(
      extensibleKvCacheHint(["0 KV cache blocks (0.0 GiB) fit within the requested 15.13 GiB"]),
    ).toBeNull();
    const refusal =
      "ValueError: No available memory for the cache blocks. The KV cache gets what is left after the model, its activations, CUDA graphs and warmup within `gpu_memory_utilization`=0.95; increase it (with the extensible KV cache it defaults to 1.0) or decrease `max_model_len` or `max_num_seqs`.";
    const hint = extensibleKvCacheHint([refusal]);
    expect(hint).toContain("extensible KV cache");
    expect(hint).toContain("Disable extensible KV cache");
    expect(hint).toContain("Advanced Options");
    expect(hint).not.toContain("suggests");
    // When the excerpt also carries vLLM's usage line, its own suggested classic KV size is quoted.
    const withSuggestion = extensibleKvCacheHint([
      "INFO [gpu_worker.py:1237] Actual usage is 13.48 GiB for consumed memory (weights + non-torch), 0.09 GiB for peak activation, and 0.0 GiB for CUDAGraph memory. Replace gpu_memory_utilization config with `--kv-cache-memory=1513541837` (1.41 GiB) to fit into requested memory, or `--kv-cache-memory=1827275776` (1.7 GiB) to fully utilize gpu memory.",
      refusal,
    ]);
    expect(withSuggestion).toContain("suggests 1.4 GiB of KV cache");
  });
});

describe("vram pressure and concurrency cues", () => {
  test("pressure sums loaded bases against total VRAM with shared bands", () => {
    expect(vramPressure([], 1000)).toBeNull();
    expect(vramPressure([undefined], 1000)).toBeNull();
    expect(vramPressure([100], undefined)).toBeNull();
    expect(vramPressure([500, 300], 1000)).toMatchObject({
      estimatedBytes: 800,
      percent: 80,
      band: "elevated",
      unknownLoaded: 0,
    });
    expect(vramPressure([950], 1000)?.band).toBe("critical");
    expect(vramPressure([1500], 1000)?.percent).toBe(150);
    expect(vramPressure([500, undefined], 1000)).toMatchObject({
      estimatedBytes: 500,
      band: "normal",
      unknownLoaded: 1,
    });
  });

  test("waiting and at-capacity are attention cues; plain running stays quiet", () => {
    expect(concurrencyCue({})).toBeNull();
    expect(concurrencyCue({ maxConcurrent: 16 })).toEqual({
      text: "Up to 16 requests at once",
      tone: "normal",
    });
    expect(concurrencyCue({ activeRequests: 2, maxConcurrent: 16 })).toEqual({
      text: "2 running · up to 16 at once",
      tone: "normal",
    });
    expect(concurrencyCue({ activeRequests: 14, maxConcurrent: 16 })?.tone).toBe("elevated");
    expect(concurrencyCue({ activeRequests: 16, maxConcurrent: 16 })).toEqual({
      text: "16 running — at capacity",
      tone: "critical",
    });
    expect(concurrencyCue({ activeRequests: 3, waitingRequests: 2, maxConcurrent: 8 })).toEqual({
      text: "3 running · 2 waiting for a slot (up to 8 at once)",
      tone: "elevated",
    });
    expect(concurrencyCue({ activeRequests: 0 })?.text).toBe("0 running");
  });
});

describe("backend chips", () => {
  const model = {
    engine: "ollama",
    modelId: "llama3.2",
    capabilities: ["chat"],
    capabilitiesKnown: true,
    state: "loaded",
    format: "gguf",
    digest: "a".repeat(64),
  } satisfies LocalAiModelReport;
  const engines: LocalAiEngineReport[] = [
    { engine: "ollama", available: true, formats: ["gguf"] },
    { engine: "docker-model-runner", available: true, formats: ["gguf", "safetensors"] },
    { engine: "vllm-docker", available: true, formats: ["safetensors", "safetensors-awq"] },
    { engine: "hipfire", available: false, reason: "not-installed" },
  ];

  test("only supporting backends chip: present by digest, format-compatible, or missing-but-compatible", () => {
    const onDmr = { ...model, engine: "docker-model-runner" as const, state: "unloaded" as const };
    const chips = backendChipsFor(model, engines, [model, onDmr]);
    // vLLM cannot serve GGUF and Hipfire is unavailable with unknown formats: neither chips.
    expect(chips.map((chip) => [chip.engine, chip.kind])).toEqual([
      ["ollama", "present"],
      ["docker-model-runner", "present"],
    ]);
    expect(chips[0]?.label).toContain("Loaded");
    expect(chips[1]?.label).toContain("Unloaded");
  });

  test("a format-compatible missing backend chips as missing with its reason", () => {
    const withHipfire: LocalAiEngineReport[] = [
      { engine: "ollama", available: true, formats: ["gguf"] },
      { engine: "hipfire", available: false, reason: "not-installed", formats: ["gguf"] },
    ];
    const chips = backendChipsFor(model, withHipfire, [model]);
    const hipfire = chips.find((chip) => chip.engine === "hipfire");
    expect(hipfire?.kind).toBe("missing");
    expect(hipfire?.label).toContain("Not installed");
  });

  test("an unknown-state present instance chips as Present, not Unknown", () => {
    const unknownModel = { ...model, state: "unknown" as const };
    const chips = backendChipsFor(unknownModel, engines, [unknownModel]);
    expect(chips.find((chip) => chip.engine === "ollama")?.label).toBe("Ollama · Present");
  });

  test("a Hipfire-format model chips no other backend, and a GGUF model never chips Hipfire", () => {
    const enginesAll: LocalAiEngineReport[] = [
      { engine: "hipfire", available: true, formats: ["hipfire"] },
      { engine: "docker-model-runner", available: true, formats: ["gguf"] },
      { engine: "vllm-docker", available: true, formats: ["safetensors"] },
      { engine: "ollama", available: true, formats: ["gguf"] },
    ];
    const converted: LocalAiModelReport = {
      engine: "hipfire",
      modelId: "qwen3.5:9b-mq4",
      format: "hipfire",
      capabilities: ["chat"],
      capabilitiesKnown: true,
      state: "loaded",
    };
    // Only Hipfire itself chips: DMR/vLLM/Ollama cannot serve MQ bytes, so none of them is
    // offered as holding or available for these weights (no silent duplication-by-import).
    expect(backendChipsFor(converted, enginesAll, [converted]).map((chip) => chip.engine)).toEqual([
      "hipfire",
    ]);
    const gguf = {
      ...converted,
      engine: "ollama" as const,
      format: "gguf",
      state: "unloaded" as const,
    };
    expect(
      backendChipsFor(gguf, enginesAll, [gguf]).some((chip) => chip.engine === "hipfire"),
    ).toBe(false);
    // And no backend can import the converted weights: its only candidate is itself.
    expect(
      engineLoadCandidates(converted, [converted], enginesAll, [converted]).map(
        (entry) => entry.engine,
      ),
    ).toEqual(["hipfire"]);
  });

  test("a same-name different-digest copy is not presence, and unknown formats never guess", () => {
    const other = { ...model, engine: "docker-model-runner" as const, digest: "b".repeat(64) };
    const chips = backendChipsFor(model, engines, [model, other]);
    expect(chips.find((chip) => chip.engine === "docker-model-runner")?.kind).toBe("available");
    const noFormat = backendChipsFor({ ...model, format: undefined }, engines, [model]);
    // Unknown format on an available backend still chips as available; unknown compatibility
    // on an unavailable backend (Hipfire here) does not chip at all.
    expect(noFormat.find((chip) => chip.engine === "vllm-docker")?.kind).toBe("available");
    expect(noFormat.some((chip) => chip.engine === "hipfire")).toBe(false);
  });
});

describe("same-weights grouping", () => {
  function instance(over: Partial<LocalAiModelReport>): LocalAiModelReport {
    return {
      engine: "ollama",
      modelId: "model",
      capabilities: ["chat"],
      capabilitiesKnown: true,
      state: "unloaded",
      ...over,
    };
  }

  test("equal digests group outright; differing engine digests group by slug and size", () => {
    const gib = 1024 * 1024 * 1024;
    const byDigest = instance({ modelId: "a", digest: "d".repeat(64), sizeBytes: gib });
    const sameDigest = instance({
      engine: "docker-model-runner",
      modelId: "totally-different",
      digest: "d".repeat(64),
      sizeBytes: 5,
    });
    expect(modelsRepresentSameWeights(byDigest, sameDigest)).toBe(true);

    // DMR reports a manifest digest, a bind-mounted vLLM import a fileset digest: different
    // digests, same hub identity (`hf.co/` prefix stripped) and same reported size.
    const onDmr = instance({
      engine: "docker-model-runner",
      modelId: "hf.co/owner/repo",
      digest: "f".repeat(64),
      sizeBytes: 5 * gib,
    });
    const onVllm = instance({
      engine: "vllm-docker",
      modelId: "owner/repo",
      digest: "e".repeat(64),
      sizeBytes: 5 * gib,
    });
    expect(modelsRepresentSameWeights(onDmr, onVllm)).toBe(true);
  });

  test("approximately-equal sizes group; genuinely different sizes or identities do not", () => {
    const gib = 1024 * 1024 * 1024;
    const base = instance({ modelId: "org/repo", sizeBytes: 5 * gib });
    // DMR's human-rounded size vs exact hub bytes (plus config/tokenizer file-set delta).
    expect(
      modelsRepresentSameWeights(
        base,
        instance({ modelId: "org/repo", sizeBytes: 5 * gib - 50 * 1024 * 1024 }),
      ),
    ).toBe(true);
    expect(
      modelsRepresentSameWeights(base, instance({ modelId: "org/repo", sizeBytes: 6 * gib })),
    ).toBe(false);
    expect(
      modelsRepresentSameWeights(base, instance({ modelId: "org/other", sizeBytes: 5 * gib })),
    ).toBe(false);
    // A quant tag stays a distinct slug token: Q8 is not the Q4 weights.
    expect(
      modelsRepresentSameWeights(
        instance({ modelId: "org/repo:Q4_K_M", sizeBytes: 5 * gib }),
        instance({ modelId: "org/repo:Q8_0", sizeBytes: 5 * gib }),
      ),
    ).toBe(false);
  });

  test("an unreported size still groups by identity; the same store directory always does", () => {
    const gib = 1024 * 1024 * 1024;
    // A container-derived instance after a Worker restart: slug-addressed, no size reported.
    const containerDerived = instance({ engine: "vllm-docker", modelId: "hf-co-org-repo" });
    const onDmr = instance({
      engine: "docker-model-runner",
      modelId: "hf.co/org/repo",
      sizeBytes: 5 * gib,
    });
    expect(modelsRepresentSameWeights(onDmr, containerDerived)).toBe(true);

    // A bind-mounted import serves from the very directory the source instance reports,
    // whatever either side reports for size or name.
    const bundleDir = "/models/bundles/sha256/abc/model";
    const imported = instance({
      engine: "vllm-docker",
      modelId: "something-else",
      storePath: bundleDir,
      sizeBytes: 9 * gib,
    });
    const source = instance({
      engine: "docker-model-runner",
      modelId: "hf.co/org/repo",
      storePath: bundleDir,
      sizeBytes: 5 * gib,
    });
    expect(modelsRepresentSameWeights(source, imported)).toBe(true);

    // DMR's catalog prefix (`ai/<name>`) vs the hub org identity: same final name segment at
    // approximately equal size groups; at a genuinely different size it does not.
    const catalog = instance({
      engine: "docker-model-runner",
      modelId: "ai/smollm2",
      sizeBytes: 5 * gib,
    });
    const hub = instance({
      engine: "vllm-docker",
      modelId: "hf.co/HuggingFaceTB/smollm2",
      sizeBytes: 5 * gib - 10 * 1024 * 1024,
    });
    expect(modelsRepresentSameWeights(catalog, hub)).toBe(true);
    expect(modelsRepresentSameWeights(catalog, instance({ ...hub, sizeBytes: 9 * gib }))).toBe(
      false,
    );
  });

  test("a sizeless DMR/vLLM pair folds by repository segment; quant segments need matching sizes", () => {
    const gib = 1024 * 1024 * 1024;
    const onDmr = instance({
      engine: "docker-model-runner",
      modelId: "ai/nanbeige4.3-3b",
      sizeBytes: 2 * gib,
    });
    // The vLLM instance reports no size (known entry before any measured load): the shared
    // repository segment still folds it into DMR's catalog tag as one entry.
    const hubSizeless = instance({ engine: "vllm-docker", modelId: "nanbeige/nanbeige4.3-3b" });
    expect(modelsRepresentSameWeights(onDmr, hubSizeless)).toBe(true);
    // The container-slug form after a Worker restart folds the same way.
    const containerSlug = instance({
      engine: "vllm-docker",
      modelId: "hf-co-nanbeige-nanbeige4-3-3b",
    });
    expect(modelsRepresentSameWeights(onDmr, containerSlug)).toBe(true);
    // Genuinely different reported sizes still separate a same-segment pair.
    expect(
      modelsRepresentSameWeights(
        onDmr,
        instance({
          engine: "vllm-docker",
          modelId: "nanbeige/nanbeige4.3-3b",
          sizeBytes: 3 * gib,
        }),
      ),
    ).toBe(false);
    // A quant-suffixed segment folds with its bare repository segment only at matching
    // reported sizes — never on spelling alone when a size is unreported.
    const quant = instance({
      engine: "docker-model-runner",
      modelId: "ai/nanbeige4.3-3b:Q4_K_M",
      sizeBytes: 2 * gib,
    });
    expect(
      modelsRepresentSameWeights(
        quant,
        instance({
          engine: "vllm-docker",
          modelId: "nanbeige/nanbeige4.3-3b",
          sizeBytes: 2 * gib,
        }),
      ),
    ).toBe(true);
    expect(modelsRepresentSameWeights(quant, hubSizeless)).toBe(false);
  });

  test("a Hipfire instance never folds into a non-Hipfire entry, whatever the name or size", () => {
    const gib = 1024 * 1024 * 1024;
    // Same base model, slug, and reported size — but Hipfire's MQ bytes are converted bytes,
    // not the GGUF/safetensors weights the other engine serves.
    const converted = instance({
      engine: "hipfire",
      modelId: "qwen3.5:9b-mq4",
      format: "hipfire",
      sizeBytes: 5 * gib,
    });
    const source = instance({
      engine: "docker-model-runner",
      modelId: "ai/qwen3.5:9b-mq4",
      format: "gguf",
      sizeBytes: 5 * gib,
    });
    expect(modelsRepresentSameWeights(converted, source)).toBe(false);
    expect(modelsRepresentSameWeights(source, converted)).toBe(false);
    // Two Hipfire instances of the same converted weights still group together.
    expect(
      modelsRepresentSameWeights(
        converted,
        instance({ engine: "hipfire", modelId: "qwen3.5:9b-mq4", sizeBytes: 5 * gib }),
      ),
    ).toBe(true);
  });

  test("primary instance prefers loaded, then a known state, over unknown", () => {
    const unknown = instance({ modelId: "a", state: "unknown" });
    const unloaded = instance({ modelId: "b", state: "unloaded" });
    const loaded = instance({ modelId: "c", state: "loaded" });
    expect(primaryInstanceForGroup([unknown, unloaded])).toBe(unloaded);
    expect(primaryInstanceForGroup([unknown, loaded])).toBe(loaded);
    expect(primaryInstanceForGroup([unknown])).toBe(unknown);
  });

  test("groups preserve order and fold only proven matches", () => {
    const gib = 1024 * 1024 * 1024;
    const dmr = instance({
      engine: "docker-model-runner",
      modelId: "hf.co/owner/repo",
      sizeBytes: 5 * gib,
    });
    const other = instance({ engine: "ollama", modelId: "other:7b", sizeBytes: 4 * gib });
    const vllm = instance({
      engine: "vllm-docker",
      modelId: "owner/repo",
      sizeBytes: 5 * gib,
    });
    const groups = groupModelInstances([dmr, other, vllm]);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toEqual([dmr, vllm]);
    expect(groups[1]).toEqual([other]);
  });

  test("group chips name every folded runner present with its own state", () => {
    const gib = 1024 * 1024 * 1024;
    const onDmr = instance({
      engine: "docker-model-runner",
      modelId: "hf.co/owner/repo",
      digest: "f".repeat(64),
      sizeBytes: 5 * gib,
    });
    const onVllm = instance({
      engine: "vllm-docker",
      modelId: "owner/repo",
      digest: "e".repeat(64),
      sizeBytes: 5 * gib,
      state: "loaded",
    });
    const engines: LocalAiEngineReport[] = [
      { engine: "docker-model-runner", available: true, formats: ["safetensors"] },
      { engine: "vllm-docker", available: true, formats: ["safetensors"] },
      { engine: "ollama", available: true, formats: ["safetensors"] },
    ];
    const chips = backendChipsForGroup(onDmr, [onDmr, onVllm], engines, [onDmr, onVllm]);
    expect(chips).toEqual([
      { engine: "docker-model-runner", label: "Docker Model Runner · Unloaded", kind: "present" },
      { engine: "vllm-docker", label: "vLLM (Docker) · Loaded", kind: "present" },
      { engine: "ollama", label: "Ollama · Available", kind: "available" },
    ]);
  });
});

describe("backend list entries", () => {
  const customEngine: LocalAiEngineReport = { engine: "custom-image", available: true };
  const presetModel: LocalAiModelReport = {
    engine: "custom-image",
    modelId: "unlimited-ocr",
    name: "baidu/Unlimited-OCR",
    capabilities: ["ocr"],
    capabilitiesKnown: true,
    state: "unloaded",
    declaration: {
      id: "unlimited-ocr",
      label: "baidu/Unlimited-OCR",
      image: "vllm/vllm-openai:unlimited-ocr",
      argv: ["{model}"],
      port: 8010,
      healthPath: "/health",
      capabilities: ["ocr"],
      envNames: [],
      endpointKind: "openai-compatible",
    },
  };
  const configuredModel: LocalAiModelReport = {
    engine: "custom-image",
    modelId: "my-ocr",
    capabilities: ["ocr"],
    capabilitiesKnown: true,
    state: "loaded",
    declaration: {
      id: "my-ocr",
      image: "localhost/my-ocr:latest",
      argv: [],
      port: 9100,
      healthPath: "/h",
      capabilities: ["ocr"],
      envNames: [],
      endpointKind: "custom",
    },
  };
  const reportWith = (over: Partial<LocalAiReport>): LocalAiReport => ({
    workerId: "worker-1",
    observedAt: 1,
    engines: [customEngine, { engine: "ollama", available: true }],
    models: [],
    operations: [],
    actions: [],
    resolutions: [],
    preflights: [],
    ...over,
  });

  test("offline Docker daemons offer recovery instead of reinstalling", () => {
    const report = reportWith({
      engines: [
        { engine: "hipfire", available: false, reason: "docker-stopped" },
        { engine: "ollama", available: false, reason: "docker-unresponsive" },
        { engine: "ollama", available: true },
      ],
    });
    const entries = backendListEntries(report);
    expect(entries.map((row) => [row.status.label, row.dockerAction])).toEqual([
      ["Offline", "start"],
      ["Offline", "restart"],
      ["Available", undefined],
    ]);
    expect(report.engines.map((engine) => showInstallFor(engine))).toEqual([false, false, false]);
    report.operations.push({
      clientId: "unload-qwen",
      kind: "stop",
      modelId: "qwen",
      engine: "hipfire",
      state: "running",
    });
    const restarting = backendListEntries(report)[0];
    expect(restarting?.status.label).toBe("Starting");
    expect(restarting?.dockerAction).toBeUndefined();
  });

  test("each custom declaration is its own named row; unpulled presets read Not pulled", () => {
    const entries = backendListEntries(
      reportWith({
        models: [presetModel, configuredModel],
        presets: [
          {
            id: "unlimited-ocr",
            label: "baidu/Unlimited-OCR",
            image: "vllm/vllm-openai:unlimited-ocr",
            capabilities: ["ocr"],
          },
          { id: "future-preset", image: "img/future:1", capabilities: ["chat"] },
        ],
      }),
    );
    const titles = entries.map((entry) => entry.title);
    expect(titles).toContain("Ollama");
    expect(titles).not.toContain("Custom image");
    const preset = entries.find((entry) => entry.modelId === "unlimited-ocr");
    expect(preset).toMatchObject({
      title: "baidu/Unlimited-OCR",
      status: { label: "Unloaded" },
      loadedCount: 0,
      // A pulled preset can be deleted: its row offers Uninstall… as a preset deletion.
      canUninstall: true,
      isPreset: true,
      image: "vllm/vllm-openai:unlimited-ocr",
    });
    expect(preset?.detail).toContain("vllm/vllm-openai:unlimited-ocr");
    expect(preset?.declaration?.id).toBe("unlimited-ocr");
    const configured = entries.find((entry) => entry.modelId === "my-ocr");
    expect(configured).toMatchObject({
      title: "my-ocr",
      status: { label: "Loaded" },
      loadedCount: 1,
      canUninstall: true,
      isPreset: false,
      image: "localhost/my-ocr:latest",
    });
    expect(configured?.detail).toContain("localhost/my-ocr:latest");
    const future = entries.find((entry) => entry.modelId === "future-preset");
    expect(future).toMatchObject({
      title: "future-preset",
      status: { label: "Not pulled" },
      // Nothing of a not-yet-pulled preset is installed, so no Uninstall… is offered.
      canUninstall: false,
      isPreset: true,
    });
    expect(future?.declaration).toBeUndefined();
  });

  test("the uninstall gate is per-declaration for custom-image, engine-wide elsewhere", () => {
    const custom: LocalAiEngineReport = { engine: "custom-image", available: true };
    expect(showUninstallFor(custom)).toBe(false);
    expect(showUninstallFor(custom, "unlimited-ocr")).toBe(true);
    expect(showUninstallFor({ engine: "vllm-docker", available: true })).toBe(true);
    expect(showUninstallFor({ engine: "ollama", available: true })).toBe(true);
    expect(showUninstallFor({ engine: "docker-model-runner", available: true })).toBe(false);
    // Hipfire: no saved run mode (report alone) and binary mode keep owner instructions;
    // Docker mode's container and image are Radium's to remove.
    const hipfire: LocalAiEngineReport = { engine: "hipfire", available: true };
    expect(showUninstallFor(hipfire)).toBe(false);
    expect(showUninstallFor(hipfire, undefined, "binary")).toBe(false);
    expect(showUninstallFor(hipfire, undefined, "docker")).toBe(true);
  });

  test("socket permission denied names the access remedy on declaration rows", () => {
    const entries = backendListEntries(
      reportWith({
        engines: [{ engine: "custom-image", available: false, reason: "docker-permission-denied" }],
        models: [configuredModel],
      }),
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]?.status.label).toBe("Unavailable");
    expect(entries[0]?.detail).toContain("Docker needs sudo access");
    expect(entries[0]?.detail).toContain("localhost/my-ocr:latest");
  });

  test("custom entries partition by backend availability; standard engines stay flat", () => {
    const available = backendListEntries(reportWith({ models: [presetModel, configuredModel] }));
    const grouped = groupBackendEntries(available);
    expect(grouped.standard.map((entry) => entry.title)).toEqual(["Ollama"]);
    expect(grouped.customAvailable.map((entry) => entry.modelId)).toEqual([
      "unlimited-ocr",
      "my-ocr",
    ]);
    expect(grouped.customUnavailable).toEqual([]);

    const unavailable = backendListEntries(
      reportWith({
        engines: [{ engine: "custom-image", available: false, reason: "docker-unavailable" }],
        models: [configuredModel],
      }),
    );
    const groupedDown = groupBackendEntries(unavailable);
    expect(groupedDown.standard).toEqual([]);
    expect(groupedDown.customAvailable).toEqual([]);
    expect(groupedDown.customUnavailable.map((entry) => entry.modelId)).toEqual(["my-ocr"]);

    expect(groupBackendEntries([])).toEqual({
      standard: [],
      customAvailable: [],
      customUnavailable: [],
    });
  });

  test("no declarations or presets keeps the generic Custom image row", () => {
    const entries = backendListEntries(reportWith({}));
    expect(entries.map((entry) => entry.title)).toEqual(["Custom image", "Ollama"]);
    // The generic row stands for no single declaration, so it offers no uninstall.
    expect(entries.map((entry) => entry.canUninstall)).toEqual([false, true]);
    expect(backendListEntries(undefined)).toEqual([]);
    expect(backendListEntries(null)).toEqual([]);
  });
});

describe("load fit", () => {
  const known = estimateFootprint({
    weightsBytes: 30_000,
    kv: { layers: 1, kvHeads: 1, headDim: 1 },
    contextLength: 1000,
  });
  const basis = known.maxBytes ?? 0;
  const half = Math.ceil(basis / 2);
  const devices = [
    { index: 0, name: "GPU A", vramTotalBytes: half },
    { index: 1, name: "GPU B", vramTotalBytes: half },
  ];

  test("tensor parallel fits two GPUs where one spills, with a per-GPU share", () => {
    const hardware = { vramBytes: half * 2, freeRamBytes: basis, devices };
    const single = loadFit({
      estimate: known,
      hardware,
      distribution: { method: "single", gpuIndexes: [0] },
    });
    expect(single.verdict).toBe("spill");
    const dual = loadFit({
      estimate: known,
      hardware,
      distribution: { method: "tensor", gpuIndexes: [0, 1] },
    });
    expect(dual.verdict).toBe("fits");
    expect(dual.selectedVramBytes).toBe(half * 2);
    expect(dual.perGpuBytes).toBe(Math.ceil((dual.basisBytes ?? 0) / 2));
    expect(dual.headline).toContain("tensor parallel");
  });

  test("a saved utilization budgets the fit against its share of the card, and names the reservation", () => {
    const hardware = { vramBytes: half * 2, devices };
    // Basis spans a little over half the two-GPU total: fits the card, but not a 50% budget.
    const full = loadFit({
      estimate: known,
      hardware,
      distribution: { method: "single", gpuIndexes: [0, 1] },
    });
    expect(full.verdict).toBe("fits");
    expect(full.budgetBytes).toBeUndefined();
    const budgeted = loadFit({
      estimate: known,
      hardware,
      distribution: { method: "single", gpuIndexes: [0, 1] },
      gpuMemoryUtilization: 0.5,
    });
    expect(budgeted.budgetBytes).toBe(half);
    expect(budgeted.gpuMemoryUtilization).toBe(0.5);
    expect(budgeted.verdict).not.toBe("fits");
    expect(budgeted.headline).toContain("50% utilization budget");
    expect(fitBreakdownLine(budgeted)).toContain("reserves up to 50% of the card");
    expect(fitMeterValueText(budgeted)).toContain("budget");
  });

  test("pipeline reports total-only, and unknown hardware stays unknown", () => {
    const piped = loadFit({
      estimate: known,
      hardware: { devices },
      distribution: { method: "pipeline", gpuIndexes: [0, 1] },
    });
    expect(piped.perGpuBytes).toBeUndefined();
    expect(piped.headline).toContain("pipeline parallel");
    const unknown = loadFit({
      estimate: known,
      hardware: undefined,
      distribution: { method: "tensor", gpuIndexes: [], manualCount: 2 },
    });
    expect(unknown.verdict).toBe("unknown");
    expect(unknown.gpuCount).toBe(2);
    const unsized = loadFit({
      estimate: estimateFootprint({}),
      hardware: { devices },
      distribution: { method: "single", gpuIndexes: [0] },
    });
    expect(unsized.verdict).toBe("unknown");
    expect(unsized.headline).toContain("unknown");
  });

  test("evidence lines humanize known shapes and drop restated facts", () => {
    expect(evidenceLabel("format:gguf")).toBe("Format gguf");
    expect(evidenceLabel("serving-engine:ollama:available")).toBe("Ollama available");
    expect(evidenceLabel("serving-engine:hipfire:not-installed")).toBe("Hipfire: Not installed");
    expect(evidenceLabel("weights-only-lower-bound")).toContain("KV");
    expect(evidenceLabel("storage-bytes:123")).toBeNull();
    expect(evidenceLabel("spill-to-ram-bytes:5")).toBeNull();
    expect(evidenceLabel("kv-cache-dtype:fp8")).toBe("KV cache dtype fp8");
  });
});

describe("engine load candidates", () => {
  const gib = 1024 * 1024 * 1024;
  function instance(over: Partial<LocalAiModelReport>): LocalAiModelReport {
    return {
      engine: "docker-model-runner",
      modelId: "hf.co/owner/repo",
      capabilities: ["chat"],
      capabilitiesKnown: true,
      state: "unloaded",
      format: "safetensors",
      sizeBytes: 5 * gib,
      digest: "f".repeat(64),
      ...over,
    };
  }
  const engines: LocalAiEngineReport[] = [
    { engine: "docker-model-runner", available: true, formats: ["safetensors"] },
    { engine: "vllm-docker", available: true, formats: ["safetensors"] },
    { engine: "ollama", available: true, formats: ["safetensors"] },
    { engine: "hipfire", available: false, reason: "not-installed", formats: ["safetensors"] },
    { engine: "custom-image", available: true, formats: ["safetensors"] },
  ];

  test("present, importable, and missing backends list in menu order with their references", () => {
    const primary = instance({});
    const onVllm = instance({
      engine: "vllm-docker",
      modelId: "owner/repo",
      digest: "e".repeat(64),
      state: "loaded",
    });
    const group = [primary, onVllm];
    const candidates = engineLoadCandidates(primary, group, engines, group);
    // Custom-image never imports by reference; Hipfire names its missing reason, disabled.
    expect(candidates.map((entry) => [entry.engine, entry.kind])).toEqual([
      ["docker-model-runner", "present"],
      ["vllm-docker", "present"],
      ["ollama", "import"],
      ["hipfire", "missing"],
    ]);
    expect(candidates[0]?.model).toBe(primary);
    expect(candidates[1]?.model).toBe(onVllm);
    expect(candidates[2]?.reference).toBe("hf.co/owner/repo");
    expect(candidates[3]?.reason).toBe("Not installed");
  });

  test("a reference with no owner segment imports nowhere; incompatible backends never list", () => {
    const primary = instance({ engine: "ollama", modelId: "llama3.2", format: "gguf" });
    const ggufEngines: LocalAiEngineReport[] = [
      { engine: "ollama", available: true, formats: ["gguf"] },
      { engine: "docker-model-runner", available: true, formats: ["gguf"] },
      { engine: "vllm-docker", available: true, formats: ["safetensors-awq"] },
    ];
    const candidates = engineLoadCandidates(primary, [primary], ggufEngines, [primary]);
    expect(candidates.map((entry) => [entry.engine, entry.kind])).toEqual([["ollama", "present"]]);
  });
});

describe("sibling fact fallback for the VRAM bar", () => {
  const gib = 1024 * 1024 * 1024;
  // A container-derived vLLM instance after a Worker restart: slug id, no size/KV reported.
  const onVllm: LocalAiModelReport = {
    engine: "vllm-docker",
    modelId: "hf-co-owner-repo",
    capabilities: ["chat"],
    capabilitiesKnown: true,
    state: "unloaded",
  };
  const onDmr: LocalAiModelReport = {
    engine: "docker-model-runner",
    modelId: "hf.co/owner/repo",
    capabilities: ["chat"],
    capabilitiesKnown: true,
    state: "unloaded",
    sizeBytes: 5 * gib,
    trainedMaxContext: 32768,
    kv: { layers: 12, kvHeads: 10, headDim: 128 },
  };

  test("a sizeless vLLM instance sizes from its DMR sibling", () => {
    const facts = effectiveModelFacts(onVllm, [onDmr]);
    expect(facts.weightsBytes).toBe(5 * gib);
    expect(facts.kv).toEqual({ layers: 12, kvHeads: 10, headDim: 128 });
    expect(facts.trainedMaxContext).toBe(32768);
    // The instance's own facts always win over a sibling's.
    expect(effectiveModelFacts(onDmr, [onVllm]).weightsBytes).toBe(5 * gib);
    expect(effectiveModelFacts({ ...onVllm, sizeBytes: 99 }, [onDmr]).weightsBytes).toBe(99);
  });

  test("the fit text draws a bar from sibling facts where the instance alone has none", () => {
    const report: LocalAiEngineReport = { engine: "vllm-docker", available: true };
    const hardware = { vramBytes: 16 * gib };
    expect(candidateFitText(onVllm, report, undefined, hardware)).toBeUndefined();
    expect(
      candidateFitText(onVllm, report, undefined, hardware, effectiveModelFacts(onVllm, [onDmr])),
    ).toContain("of 16.0 GiB VRAM");
  });
});

describe("operation coverage by model row", () => {
  const model: LocalAiModelReport = {
    engine: "vllm-docker",
    modelId: "owner/repo",
    capabilities: ["chat"],
    capabilitiesKnown: true,
    state: "starting",
  };
  const op = (over: Partial<LocalAiOperationReport>): LocalAiOperationReport => ({
    clientId: "c1",
    kind: "load",
    engine: "vllm-docker",
    modelId: "owner/repo",
    state: "running",
    ...over,
  });

  test("in-flight duplicates hide unless the operation carries progress", () => {
    expect(operationCoveredByModelRow(op({}), [model])).toBe(true);
    expect(operationCoveredByModelRow(op({ kind: "pull", progressPercent: 40 }), [model])).toBe(
      false,
    );
    expect(operationCoveredByModelRow(op({ modelId: undefined }), [model])).toBe(false);
  });

  test("any failure with a model row is covered (the row carries it, box or not)", () => {
    const failed = op({ state: "failed", errorCode: "LOCAL_AI_FAILED" });
    // Even a stopped model row carries the operation's code/output now, so no second box.
    expect(operationCoveredByModelRow(failed, [model])).toBe(true);
    expect(operationCoveredByModelRow({ ...failed, detail: ["boom"] }, [model])).toBe(true);
    expect(
      operationCoveredByModelRow(op({ state: "failed", errorCode: "LOCAL_AI_DISK_FULL" }), [model]),
    ).toBe(true);
    // No matching model row (engine-wide install): the operation row stays.
    expect(operationCoveredByModelRow(op({ state: "failed", modelId: undefined }), [model])).toBe(
      false,
    );
    expect(operationCoveredByModelRow(failed, [])).toBe(false);
  });
});
