import { describe, expect, test } from "bun:test";
import type {
  LocalAiEngineReport,
  LocalAiModelReport,
  LocalAiReport,
  LocalAiPreflight,
  LocalAiResolution,
} from "contracts/local-ai/contract";

import {
  authorForUpstream,
  backendChipsFor,
  backendListEntries,
  concurrencyCue,
  configFieldsFor,
  describeLocalAiError,
  effectiveContextFor,
  estimateFootprint,
  evidenceLabel,
  footprintFitLine,
  groupBackendEntries,
  installHintFor,
  installMayNeedSudo,
  loadFit,
  endpointIsLoopback,
  engineStatus,
  formatBytes,
  formatContextLength,
  isRegisterable,
  latestPreflight,
  latestResolution,
  modelSlugFor,
  modelStatus,
  operationStatus,
  preflightNeedsPullAnyway,
  providerSlugFor,
  showUninstallFor,
  slugifyModelId,
  sufficiencyLabel,
  unavailableReasonLabel,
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
  test("providerSlugFor scopes the slug to one Worker and engine", () => {
    expect(providerSlugFor("ollama", "550e8400-e29b-41d4-a716-446655440000")).toBe(
      "local-ollama-550e8400",
    );
    expect(providerSlugFor("docker-model-runner", "abc")).toBe("local-docker-model-runner-abc");
  });
  test("authors follow the upstream owner segment", () => {
    expect(authorForUpstream("Qwen/Qwen2.5-7B", "ollama")).toEqual({
      name: "Qwen",
      slug: "qwen",
    });
    expect(authorForUpstream("llama3.2", "ollama")).toEqual({ name: "Ollama", slug: "local-ai" });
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
    expect(preflightNeedsPullAnyway(verdict("unsupported_format"))).toBe(true);
    expect(preflightNeedsPullAnyway(verdict("fits_gpu"))).toBe(false);
    expect(preflightNeedsPullAnyway(verdict("fits_with_offload"))).toBe(false);
    expect(preflightNeedsPullAnyway(verdict("unknown"))).toBe(false);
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
    });
    expect(estimateFootprint({ weightsBytes: 1000, kv, contextLength: 0 }).known).toBe(false);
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
    expect(installHintFor("docker-model-runner", false, "service-unreachable")).toContain(
      "Model Runner host access",
    );
    expect(installHintFor("hipfire", false, "binary-missing")).toContain("Hipfire");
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
    expect(configFieldsFor["docker-model-runner"].context).toBe(false);
    expect(configFieldsFor.hipfire.context).toBe(false);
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
    expect(showUninstallFor({ engine: "hipfire", available: true })).toBe(false);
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
