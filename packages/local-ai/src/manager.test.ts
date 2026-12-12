import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

import { LocalAiError } from "./errors.js";
import { LocalAiManager } from "./manager.js";
import type {
  CatalogueEntry,
  EngineAdapter,
  EngineId,
  HardwareSnapshot,
  LocalImportRequest,
  ModelFacts,
  ModelInfo,
  StoreRootInfo,
} from "./types.js";

interface FakeOptions {
  models?: ModelInfo[];
  catalogue?: CatalogueEntry[];
  catalogueThrows?: boolean;
  listThrows?: boolean;
  storeBytesSequence?: number[];
  formats?: string[];
  importLocalImpl?: (request: LocalImportRequest) => Promise<ModelInfo>;
  installImpl?: () => Promise<{ status: "installed" }>;
  pullModel?: ModelInfo;
  loadImpl?: (modelId: string) => Promise<ModelInfo>;
  unloadImpl?: (modelId: string) => Promise<ModelInfo>;
  startImpl?: (modelId: string) => Promise<ModelInfo>;
}

/** A recording adapter stub; engine mechanics are covered by each adapter's own suite. */
class FakeAdapter implements EngineAdapter {
  readonly id: EngineId;
  pullCalls = 0;
  installCalls = 0;
  unloadCalls: string[] = [];
  closeCalls = 0;
  importLocal?: EngineAdapter["importLocal"];
  catalogue?: EngineAdapter["catalogue"];

  constructor(options: FakeOptions = {}, id: EngineId = "ollama") {
    this.id = id;
    this.options = options;
    if (options.importLocalImpl) {
      const impl = options.importLocalImpl;
      this.importLocal = async (request) => impl(request);
    }
    if (options.catalogue !== undefined || options.catalogueThrows) {
      this.catalogue = async () => {
        if (options.catalogueThrows) throw new Error("catalogue boom");
        return options.catalogue ?? [];
      };
    }
  }

  private readonly options: FakeOptions;
  private storeRootCalls = 0;

  private makeModel(modelId = "m1"): ModelInfo {
    return {
      engine: this.id,
      modelId,
      capabilities: [],
      capabilitiesKnown: false,
      state: "unloaded",
    };
  }

  async detect() {
    return { engine: this.id, available: true };
  }

  capabilityMatrix() {
    return {
      engine: this.id,
      formats: this.options.formats ?? ["gguf"],
      unloadSupport: "native" as const,
    };
  }

  async list(): Promise<ModelInfo[]> {
    if (this.options.listThrows) throw new Error("list boom");
    return this.options.models ?? [this.makeModel()];
  }

  async inspect(): Promise<ModelInfo | null> {
    return null;
  }

  async pull(): Promise<ModelInfo> {
    this.pullCalls += 1;
    return this.options.pullModel ?? this.makeModel();
  }

  async install(): Promise<{ status: "installed" }> {
    this.installCalls += 1;
    if (this.options.installImpl) return this.options.installImpl();
    throw new LocalAiError("LOCAL_AI_UNSUPPORTED");
  }

  async remove(): Promise<void> {}

  async load(modelId: string): Promise<ModelInfo> {
    if (this.options.loadImpl) return this.options.loadImpl(modelId);
    return { ...this.makeModel(), state: "loaded" };
  }

  async unload(modelId: string): Promise<ModelInfo> {
    this.unloadCalls.push(modelId);
    if (this.options.unloadImpl) return this.options.unloadImpl(modelId);
    return { ...this.makeModel(modelId), state: "unloaded" };
  }

  async start(modelId?: string): Promise<ModelInfo | null> {
    if (modelId !== undefined && this.options.startImpl) return this.options.startImpl(modelId);
    return this.makeModel();
  }

  async stop(): Promise<ModelInfo | null> {
    return this.makeModel();
  }

  async health(): Promise<boolean> {
    return true;
  }

  async tailLog(): Promise<string[]> {
    return [];
  }

  async storeRoot(): Promise<StoreRootInfo> {
    const sequence = this.options.storeBytesSequence;
    const bytesUsed = sequence
      ? sequence[Math.min(this.storeRootCalls, sequence.length - 1)]
      : undefined;
    this.storeRootCalls += 1;
    return { engine: this.id, root: "/store", bytesUsed, relocatable: true };
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
  }
}

function fakeAdapters(subject: FakeAdapter): Record<EngineId, EngineAdapter> {
  const adapters: Record<EngineId, EngineAdapter> = {
    "docker-model-runner": new FakeAdapter({}, "docker-model-runner"),
    "vllm-docker": new FakeAdapter({}, "vllm-docker"),
    ollama: new FakeAdapter(),
    hipfire: new FakeAdapter({}, "hipfire"),
    "custom-image": new FakeAdapter({}, "custom-image"),
  };
  adapters[subject.id] = subject;
  return adapters;
}

function makeManager(
  subject: FakeAdapter,
  extra: {
    fetch?: typeof fetch;
    loadModelFacts?: () => Promise<ModelFacts[]>;
    saveModelFacts?: (facts: ModelFacts[]) => void;
    hardware?: () => Promise<HardwareSnapshot | null>;
  } = {},
): LocalAiManager {
  return new LocalAiManager({
    adapters: fakeAdapters(subject),
    now: () => 1_700_000_000_000,
    ...extra,
  });
}

describe("LocalAiManager.pull", () => {
  test("happy path through an engine-tag reference records a succeeded operation", async () => {
    const ollama = new FakeAdapter();
    const manager = makeManager(ollama);

    const model = await manager.pull({
      engine: "ollama",
      reference: "m1:Q4_K_M",
      clientId: "cmd-1",
    });

    expect(model.modelId).toBe("m1");
    expect(ollama.pullCalls).toBe(1);
    const report = manager.operations().find((op) => op.clientId === "cmd-1");
    expect(report?.kind).toBe("pull");
    expect(report?.state).toBe("succeeded");
    expect(report?.engine).toBe("ollama");
  });

  test("pull imports identical local weights instead of downloading them", async () => {
    const dir = await mkdtemp(join(tmpdir(), "local-ai-manager-import-"));
    try {
      const content = "local-weights";
      const digest = createHash("sha256").update(content).digest("hex");
      const sourceFile = join(dir, "model.gguf");
      await writeFile(sourceFile, content);
      const source = new FakeAdapter({
        models: [
          {
            engine: "ollama",
            modelId: "m1",
            digest,
            sizeBytes: content.length,
            storePath: sourceFile,
            capabilities: [],
            capabilitiesKnown: false,
            state: "unloaded",
          },
        ],
      });
      const importRequests: LocalImportRequest[] = [];
      const target = new FakeAdapter(
        {
          importLocalImpl: async (request) => {
            importRequests.push(request);
            return {
              engine: "vllm-docker",
              modelId: request.modelId ?? "imported",
              capabilities: ["chat"],
              capabilitiesKnown: true,
              state: "unloaded",
            };
          },
        },
        "vllm-docker",
      );
      const fetchFn = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("/api/models/")) {
          return new Response(
            JSON.stringify({
              sha: "importsha",
              gated: false,
              private: false,
              siblings: [{ rfilename: "model.gguf", size: content.length, oid: digest }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch;
      const manager = new LocalAiManager({
        adapters: { ...fakeAdapters(target), ollama: source },
        fetch: fetchFn,
        now: () => 1_700_000_000_000,
      });

      const model = await manager.pull({
        engine: "vllm-docker",
        reference: "hf.co/owner/repo",
      });

      expect(model.modelId).toBe("hf.co/owner/repo");
      expect(target.pullCalls).toBe(0);
      expect(importRequests).toHaveLength(1);
      expect(importRequests[0]).toMatchObject({
        sourceFile,
        digest,
        modelId: "hf.co/owner/repo",
      });
      expect(importRequests[0]?.sourceDir).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a missing named variant refuses before the adapter is touched", async () => {
    const ollama = new FakeAdapter();
    const manager = makeManager(ollama);

    const failure = await manager
      .pull({ engine: "ollama", reference: "m1:Q4_K_M", variant: "Q9", clientId: "cmd-2" })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(LocalAiError);
    expect((failure as LocalAiError).code).toBe("LOCAL_AI_VARIANT_MISSING");
    expect(ollama.pullCalls).toBe(0);
    const report = manager.operations().find((op) => op.clientId === "cmd-2");
    expect(report?.state).toBe("failed");
    expect(report?.errorCode).toBe("LOCAL_AI_VARIANT_MISSING");
  });

  test("a failed operation records the engine excerpt beside its fixed code", async () => {
    const ollama = new FakeAdapter({
      installImpl: async () => {
        throw new LocalAiError("LOCAL_AI_DOWNLOAD_FAILED", [
          "dial registry.example: connection refused",
        ]);
      },
    });
    const manager = makeManager(ollama);

    const failure = await manager
      .install("ollama", { clientId: "cmd-detail" })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(LocalAiError);
    expect((failure as LocalAiError).code).toBe("LOCAL_AI_DOWNLOAD_FAILED");
    expect((failure as LocalAiError).detail).toEqual(["dial registry.example: connection refused"]);
    const report = manager.operations().find((op) => op.clientId === "cmd-detail");
    expect(report?.state).toBe("failed");
    expect(report?.errorCode).toBe("LOCAL_AI_DOWNLOAD_FAILED");
    expect(report?.detail).toEqual(["dial registry.example: connection refused"]);
  });

  test("an unexpected adapter throw records its one-line message as the excerpt", async () => {
    const ollama = new FakeAdapter({
      installImpl: async () => {
        throw new Error("spawn docker ENOENT");
      },
    });
    const manager = makeManager(ollama);

    const failure = await manager
      .install("ollama", { clientId: "cmd-spawn" })
      .catch((error: unknown) => error);

    expect((failure as LocalAiError).code).toBe("LOCAL_AI_FAILED");
    const report = manager.operations().find((op) => op.clientId === "cmd-spawn");
    expect(report?.detail).toEqual(["spawn docker ENOENT"]);
  });

  test("a context beyond the trained maximum refuses without the experimental acknowledgement", async () => {
    const ollama = new FakeAdapter();
    const fetchStub = async (input: unknown): Promise<Response> => {
      const url = String(input);
      if (url.includes("/api/models/")) {
        return new Response(
          JSON.stringify({
            sha: "abc123",
            gated: false,
            private: false,
            siblings: [{ rfilename: "model.gguf", size: 123 }],
            config: { max_position_embeddings: 8192 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ max_position_embeddings: 8192 }), { status: 200 });
    };
    const manager = makeManager(ollama, { fetch: fetchStub as unknown as typeof fetch });

    const failure = await manager
      .pull({
        engine: "ollama",
        reference: "hf.co/owner/repo",
        contextLength: 16384,
        clientId: "cmd-3",
      })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(LocalAiError);
    expect((failure as LocalAiError).code).toBe("LOCAL_AI_UNSUPPORTED");
    expect(ollama.pullCalls).toBe(0);
  });

  test("a pull whose resolved format the backend cannot serve refuses before the adapter", async () => {
    const hipfire = new FakeAdapter({ formats: ["hipfire"] }, "hipfire");
    const fetchStub = async (input: unknown): Promise<Response> => {
      const url = String(input);
      if (url.includes("/api/models/")) {
        return new Response(
          JSON.stringify({
            sha: "abc123",
            gated: false,
            private: false,
            siblings: [{ rfilename: "model-PTQ1_0.gguf", size: 5_990_000_000 }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };
    const manager = makeManager(hipfire, { fetch: fetchStub as unknown as typeof fetch });

    const failure = await manager
      .pull({
        engine: "hipfire",
        reference: "hf.co/prism-ml/Ternary-Bonsai-2.5-27B-GGUF:TQ1_0",
        variant: "model-PTQ1_0.gguf",
        clientId: "cmd-format",
      })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(LocalAiError);
    expect((failure as LocalAiError).code).toBe("LOCAL_AI_UNSUPPORTED");
    expect((failure as LocalAiError).detail?.join("\n")).toContain("gguf");
    expect(hipfire.pullCalls).toBe(0);
  });
});

describe("LocalAiManager.uninstall", () => {
  test("an adapter without uninstall reports unsupported, never a faked removal", async () => {
    const ollama = new FakeAdapter();
    const manager = makeManager(ollama);
    const failure = await manager.uninstall("ollama", {}).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(LocalAiError);
    expect((failure as LocalAiError).code).toBe("LOCAL_AI_UNSUPPORTED");
  });
});

describe("LocalAiManager.snapshot", () => {
  test("isolates a broken adapter: other engines' models and its detection still appear", async () => {
    const broken = new FakeAdapter({ listThrows: true });
    const hipfireModel: ModelInfo = {
      engine: "hipfire",
      modelId: "hf1",
      capabilities: [],
      capabilitiesKnown: false,
      state: "unloaded",
    };
    const manager = new LocalAiManager({
      adapters: {
        "docker-model-runner": new FakeAdapter({}, "docker-model-runner"),
        "vllm-docker": new FakeAdapter({}, "vllm-docker"),
        ollama: broken,
        hipfire: new FakeAdapter({ models: [hipfireModel] }, "hipfire"),
        "custom-image": new FakeAdapter({}, "custom-image"),
      },
      now: () => 1_700_000_000_000,
    });

    const snapshot = await manager.snapshot();

    expect(snapshot.models.some((model) => model.modelId === "hf1")).toBe(true);
    expect(snapshot.models.some((model) => model.engine === "ollama")).toBe(false);
    expect(snapshot.engines).toHaveLength(5);
    expect(snapshot.engines.find((entry) => entry.engine === "ollama")?.available).toBe(true);
  });

  test("detections carry the capability-matrix formats and devices-only hardware survives", async () => {
    const ollama = new FakeAdapter();
    const manager = makeManager(ollama, {
      hardware: async () => ({
        devices: [{ index: 0, name: "GPU A", vramTotalBytes: 24_000 }],
      }),
    });

    const snapshot = await manager.snapshot();

    expect(snapshot.engines.find((entry) => entry.engine === "ollama")?.formats).toEqual(["gguf"]);
    expect(snapshot.hardware?.devices).toEqual([
      { index: 0, name: "GPU A", vramTotalBytes: 24_000 },
    ]);
    expect(snapshot.presets.map((preset) => preset.id)).toEqual(["unlimited-ocr"]);
  });

  test("snapshot carries catalogue entries; a throwing catalogue contributes none", async () => {
    const hipfire = new FakeAdapter(
      {
        catalogue: [
          { engine: "hipfire", tag: "qwen3.5:9b", sizeBytes: 5_310_000_000, downloaded: true },
          { engine: "hipfire", tag: "bonsai:27b-tq2", downloaded: false },
        ],
      },
      "hipfire",
    );
    const broken = new FakeAdapter({ catalogueThrows: true }, "vllm-docker");
    const manager = new LocalAiManager({
      adapters: {
        "docker-model-runner": new FakeAdapter({}, "docker-model-runner"),
        "vllm-docker": broken,
        ollama: new FakeAdapter(),
        hipfire,
        "custom-image": new FakeAdapter({}, "custom-image"),
      },
      now: () => 1_700_000_000_000,
    });

    const snapshot = await manager.snapshot();

    expect(snapshot.catalogue).toEqual([
      { engine: "hipfire", tag: "qwen3.5:9b", sizeBytes: 5_310_000_000, downloaded: true },
      { engine: "hipfire", tag: "bonsai:27b-tq2", downloaded: false },
    ]);
    // The snapshot still reports the broken adapter's engine and models (isolation).
    expect(snapshot.engines.find((entry) => entry.engine === "vllm-docker")?.available).toBe(true);
    expect(snapshot.models.some((model) => model.engine === "vllm-docker")).toBe(true);
  });

  test("snapshot catalogue is empty when no adapter reports one", async () => {
    const snapshot = await makeManager(new FakeAdapter()).snapshot();
    expect(snapshot.catalogue).toEqual([]);
  });
});

describe("LocalAiManager residency", () => {
  const NOW = 1_700_000_000_000;
  const loadedModel = (modelId: string, lastUsedAt: number): ModelInfo => ({
    engine: "ollama",
    modelId,
    capabilities: [],
    capabilitiesKnown: false,
    state: "loaded",
    lastUsedAt,
  });

  test("reconcile evictions are recorded and visible in snapshot.actions", async () => {
    const loaded: ModelInfo = {
      engine: "ollama",
      modelId: "m1",
      capabilities: [],
      capabilitiesKnown: false,
      state: "loaded",
      lastUsedAt: 0,
    };
    const ollama = new FakeAdapter({ models: [loaded] });
    const manager = makeManager(ollama);
    manager.setResidencyDesired({
      perModel: new Map(),
      budgets: new Map([["ollama", { maxModels: 0 }]]),
    });

    const records = await manager.reconcile();

    expect(records).toEqual([
      {
        engine: "ollama",
        modelId: "m1",
        action: "evicted",
        reason: "budget",
        at: 1_700_000_000_000,
      },
    ]);
    expect(ollama.unloadCalls).toEqual(["m1"]);
    const snapshot = await manager.snapshot();
    expect(snapshot.actions).toEqual(records);
  });

  test("load reconciles again after loading so residency stays within budget", async () => {
    const models = [loadedModel("a", NOW - 3_600_000)];
    const ollama = new FakeAdapter({
      models,
      loadImpl: async (modelId) => {
        const loaded = loadedModel(modelId, NOW);
        models.push(loaded);
        return loaded;
      },
    });
    const manager = makeManager(ollama);
    manager.setResidencyDesired({
      perModel: new Map(),
      budgets: new Map([["ollama", { maxModels: 1 }]]),
    });

    const model = await manager.load("ollama", "b", { clientId: "cmd-load-b" });

    expect(model.modelId).toBe("b");
    expect(ollama.unloadCalls).toEqual(["a"]);
    expect(manager.operations().find((op) => op.clientId === "cmd-load-b")?.state).toBe(
      "succeeded",
    );
    const snapshot = await manager.snapshot();
    expect(snapshot.actions).toContainEqual({
      engine: "ollama",
      modelId: "a",
      action: "evicted",
      reason: "budget",
      at: NOW,
    });
  });

  test("a failing post-load reconcile does not fail the completed load", async () => {
    const models = [loadedModel("a", NOW - 3_600_000)];
    const ollama = new FakeAdapter({
      models,
      loadImpl: async (modelId) => {
        const loaded = loadedModel(modelId, NOW);
        models.push(loaded);
        return loaded;
      },
      unloadImpl: async () => {
        throw new LocalAiError("LOCAL_AI_FAILED");
      },
    });
    const manager = makeManager(ollama);
    manager.setResidencyDesired({
      perModel: new Map(),
      budgets: new Map([["ollama", { maxModels: 1 }]]),
    });

    const model = await manager.load("ollama", "b", { clientId: "cmd-load-b-fail" });

    expect(model.modelId).toBe("b");
    expect(ollama.unloadCalls).toEqual(["a"]);
    expect(manager.operations().find((op) => op.clientId === "cmd-load-b-fail")?.state).toBe(
      "succeeded",
    );
  });

  test("starting a model reconciles after the start so residency stays within budget", async () => {
    const models = [loadedModel("a", NOW - 3_600_000)];
    const ollama = new FakeAdapter({
      models,
      startImpl: async (modelId) => {
        const started = loadedModel(modelId, NOW);
        models.push(started);
        return started;
      },
    });
    const manager = makeManager(ollama);
    manager.setResidencyDesired({
      perModel: new Map(),
      budgets: new Map([["ollama", { maxModels: 1 }]]),
    });

    const model = await manager.start("ollama", "b", { clientId: "cmd-start-b" });

    expect(model?.modelId).toBe("b");
    expect(ollama.unloadCalls).toEqual(["a"]);
    expect(manager.operations().find((op) => op.clientId === "cmd-start-b")?.state).toBe(
      "succeeded",
    );
  });

  test("a daemon-only start adds no resident and does not reconcile", async () => {
    const models = [loadedModel("a", NOW - 3_600_000), loadedModel("b", NOW)];
    const ollama = new FakeAdapter({ models });
    const manager = makeManager(ollama);
    manager.setResidencyDesired({
      perModel: new Map(),
      budgets: new Map([["ollama", { maxModels: 1 }]]),
    });

    await manager.start("ollama", undefined, { clientId: "cmd-start-daemon" });

    expect(ollama.unloadCalls).toEqual([]);
  });
});

describe("LocalAiManager.importLocal", () => {
  test("measures added bytes from the adapter's reported store size", async () => {
    const imported: ModelInfo = {
      engine: "ollama",
      modelId: "m1",
      sizeBytes: 999,
      capabilities: [],
      capabilitiesKnown: false,
      state: "unloaded",
    };
    const ollama = new FakeAdapter({
      storeBytesSequence: [100, 175],
      importLocalImpl: async () => imported,
    });
    const manager = makeManager(ollama);

    const result = await manager.importLocal("ollama", {
      digest: "d".repeat(64),
      sourceFile: "/store/local.gguf",
      clientId: "imp-1",
    });

    expect(result.model).toBe(imported);
    expect(result.addedBytes).toBe(75);
  });

  test("an adapter without native import reports unsupported", async () => {
    const manager = makeManager(new FakeAdapter());
    const failure = await manager
      .importLocal("ollama", { digest: "d".repeat(64), sourceFile: "/x.gguf" })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(LocalAiError);
    expect((failure as LocalAiError).code).toBe("LOCAL_AI_UNSUPPORTED");
  });
});

describe("LocalAiManager.close", () => {
  test("is idempotent and closes each distinct adapter once", async () => {
    const ollama = new FakeAdapter();
    const manager = makeManager(ollama);

    await manager.close();
    await manager.close();

    expect(ollama.closeCalls).toBe(1);
  });
});

describe("LocalAiManager.install", () => {
  test("a successful install is a tracked succeeded operation", async () => {
    const ollama = new FakeAdapter({ installImpl: async () => ({ status: "installed" }) });
    const manager = makeManager(ollama);
    await expect(manager.install("ollama", { clientId: "cmd-install" })).resolves.toEqual({
      status: "installed",
    });
    expect(ollama.installCalls).toBe(1);
    const report = manager.operations().find((op) => op.clientId === "cmd-install");
    expect(report).toMatchObject({ kind: "install", state: "succeeded", engine: "ollama" });
  });

  test("a sudo-required install surfaces the fixed code on the operation", async () => {
    const vllm = new FakeAdapter(
      {
        installImpl: async () => {
          throw new LocalAiError("LOCAL_AI_SUDO_REQUIRED");
        },
      },
      "vllm-docker",
    );
    const manager = makeManager(vllm);
    const failure = await manager
      .install("vllm-docker", { clientId: "cmd-sudo" })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(LocalAiError);
    expect((failure as LocalAiError).code).toBe("LOCAL_AI_SUDO_REQUIRED");
    const report = manager.operations().find((op) => op.clientId === "cmd-sudo");
    expect(report).toMatchObject({ state: "failed", errorCode: "LOCAL_AI_SUDO_REQUIRED" });
  });

  test("a succeeded retry clears the failure it fixed; other engines' failures remain", async () => {
    let attempts = 0;
    const vllm = new FakeAdapter(
      {
        installImpl: async () => {
          attempts += 1;
          if (attempts === 1) throw new LocalAiError("LOCAL_AI_SUDO_REQUIRED");
          return { status: "installed" as const };
        },
      },
      "vllm-docker",
    );
    const ollama = new FakeAdapter(
      {
        installImpl: async () => {
          throw new LocalAiError("LOCAL_AI_FAILED");
        },
      },
      "ollama",
    );
    const adapters = fakeAdapters(vllm);
    adapters.ollama = ollama;
    const manager = new LocalAiManager({ adapters, now: () => 1_700_000_000_000 });
    await manager.install("vllm-docker", { clientId: "cmd-first" }).catch(() => undefined);
    await manager.install("ollama", { clientId: "cmd-other" }).catch(() => undefined);
    expect(manager.operations().find((op) => op.clientId === "cmd-first")).toMatchObject({
      state: "failed",
      errorCode: "LOCAL_AI_SUDO_REQUIRED",
    });
    await manager.install("vllm-docker", { clientId: "cmd-retry" });
    // The fixed failure is gone; the retry reads succeeded and the unrelated failure remains.
    expect(manager.operations().find((op) => op.clientId === "cmd-first")).toBeUndefined();
    expect(manager.operations().find((op) => op.clientId === "cmd-retry")).toMatchObject({
      state: "succeeded",
    });
    expect(manager.operations().find((op) => op.clientId === "cmd-other")).toMatchObject({
      state: "failed",
      errorCode: "LOCAL_AI_FAILED",
    });
  });

  test("an adapter without install reports unsupported, never a faked readiness", async () => {
    const hipfire = new FakeAdapter({}, "hipfire");
    const mutable = hipfire as { install?: EngineAdapter["install"] };
    mutable.install = undefined;
    const manager = makeManager(hipfire);
    const failure = await manager.install("hipfire", {}).catch((error: unknown) => error);
    expect((failure as LocalAiError).code).toBe("LOCAL_AI_UNSUPPORTED");
  });
});

describe("LocalAiManager model facts and hardware", () => {
  const hfFetch = async (input: unknown): Promise<Response> => {
    const url = String(input);
    if (url.includes("/api/models/")) {
      return new Response(
        JSON.stringify({
          sha: "abc123",
          gated: false,
          private: false,
          siblings: [{ rfilename: "model.gguf", size: 5000 }],
          config: {
            max_position_embeddings: 32768,
            num_hidden_layers: 12,
            num_key_value_heads: 10,
            num_attention_heads: 10,
            hidden_size: 1280,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("config.json")) {
      return new Response(
        JSON.stringify({
          max_position_embeddings: 32768,
          num_hidden_layers: 12,
          num_key_value_heads: 10,
          num_attention_heads: 10,
          hidden_size: 1280,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("{}", { status: 200 });
  };

  test("pull captures resolution facts, persists them, and enriches the returned model", async () => {
    const ollama = new FakeAdapter();
    const saved: ModelFacts[] = [];
    const manager = makeManager(ollama, {
      fetch: hfFetch as unknown as typeof fetch,
      saveModelFacts: (facts) => saved.push(...facts),
    });
    const model = await manager.pull({ engine: "ollama", reference: "hf.co/owner/repo" });
    expect(model.trainedMaxContext).toBe(32768);
    expect(model.kv).toEqual({ layers: 12, kvHeads: 10, headDim: 128 });
    expect(saved.some((fact) => fact.modelId === "m1" && fact.trainedMaxContext === 32768)).toBe(
      true,
    );
  });

  test("persisted facts merge into a restarted manager's snapshot", async () => {
    const ollama = new FakeAdapter();
    const manager = makeManager(ollama, {
      loadModelFacts: async () => [
        {
          engine: "ollama",
          modelId: "m1",
          trainedMaxContext: 32768,
          kv: { layers: 12, kvHeads: 10, headDim: 128 },
        },
      ],
    });
    const snapshot = await manager.snapshot();
    const model = snapshot.models.find(
      (entry) => entry.engine === "ollama" && entry.modelId === "m1",
    );
    expect(model?.trainedMaxContext).toBe(32768);
    expect(model?.kv).toEqual({ layers: 12, kvHeads: 10, headDim: 128 });
  });

  test("facts keyed by pull reference merge into a container-slug instance after restart", async () => {
    // A vLLM instance listed from its container after a Worker restart is addressed by slug
    // (`hf-co-owner-repo`); facts persisted under the hub reference must still fill its size/KV,
    // or the web fit has no basis and draws no VRAM bar.
    const vllm = new FakeAdapter(
      {
        models: [
          {
            engine: "vllm-docker",
            modelId: "hf-co-owner-repo",
            capabilities: ["chat"],
            capabilitiesKnown: true,
            state: "unloaded",
          },
        ],
      },
      "vllm-docker",
    );
    const manager = makeManager(vllm, {
      loadModelFacts: async () => [
        {
          engine: "vllm-docker",
          modelId: "owner/repo",
          sizeBytes: 5000,
          trainedMaxContext: 32768,
          kv: { layers: 12, kvHeads: 10, headDim: 128 },
        },
      ],
    });
    const snapshot = await manager.snapshot();
    const model = snapshot.models.find(
      (entry) => entry.engine === "vllm-docker" && entry.modelId === "hf-co-owner-repo",
    );
    expect(model?.sizeBytes).toBe(5000);
    expect(model?.trainedMaxContext).toBe(32768);
    expect(model?.kv).toEqual({ layers: 12, kvHeads: 10, headDim: 128 });
  });

  test("a daemon-reported KV mode learned in a snapshot persists as a fact", async () => {
    const resident: ModelInfo = {
      engine: "hipfire",
      modelId: "qwen3.5:9b-mq4",
      format: "hipfire",
      capabilities: ["chat"],
      capabilitiesKnown: true,
      state: "loaded",
      kvCacheDtype: "q8",
    };
    const saved: ModelFacts[] = [];
    const hipfire = new FakeAdapter({ models: [resident] }, "hipfire");
    const manager = makeManager(hipfire, {
      saveModelFacts: (facts) => saved.push(...facts),
    });
    await manager.snapshot();
    expect(
      saved.some((fact) => fact.modelId === "qwen3.5:9b-mq4" && fact.kvCacheDtype === "q8"),
    ).toBe(true);
    // After a restart the model is unloaded and reports no mode; the learned fact fills it.
    const unloaded = new FakeAdapter(
      { models: [{ ...resident, state: "unloaded", kvCacheDtype: undefined }] },
      "hipfire",
    );
    const restarted = makeManager(unloaded, {
      loadModelFacts: async () => saved.filter((fact) => fact.engine === "hipfire"),
    });
    const model = (await restarted.snapshot()).models.find((entry) => entry.engine === "hipfire");
    expect(model?.kvCacheDtype).toBe("q8");
    expect(model?.format).toBe("hipfire");
  });

  // The hub stub for base-checkpoint evidence learning: the converted file's registry
  // repository declares `base_model`, and the base repo's config is a hybrid Qwen3.5
  // config (8 full-attention layers of 32) whose evidence the resolver extracts.
  function hipfireEvidenceFetch(calls: string[]): typeof fetch {
    return (async (input: unknown) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("/api/models/hipfire-models/qwen3.5-9b")) {
        return new Response(
          JSON.stringify({ cardData: { base_model: "Qwen/Qwen3.5-9B" }, siblings: [] }),
          { status: 200 },
        );
      }
      if (url.includes("/api/models/Qwen/Qwen3.5-9B/revision/")) {
        return new Response(
          JSON.stringify({
            sha: "abc123",
            gated: false,
            private: false,
            siblings: [{ rfilename: "config.json" }],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/Qwen/Qwen3.5-9B/resolve/") && url.endsWith("/config.json")) {
        return new Response(
          JSON.stringify({
            architectures: ["Qwen3_5ForConditionalGeneration"],
            text_config: {
              max_position_embeddings: 262144,
              num_hidden_layers: 32,
              layer_types: Array.from({ length: 32 }, (_, index) =>
                index % 4 === 3 ? "full_attention" : "linear_attention",
              ),
              num_key_value_heads: 4,
              num_attention_heads: 32,
              head_dim: 256,
            },
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
  }

  const hipfire9b: ModelInfo = {
    engine: "hipfire",
    modelId: "qwen3.5:9b",
    storePath: "/home/hipfire/.hipfire/models/qwen3.5-9b.mq4",
    format: "hipfire",
    capabilities: ["chat"],
    capabilitiesKnown: true,
    state: "unloaded",
    sizeBytes: 5_313_750_016,
  };

  test("a Hipfire pull learns KV evidence from its base checkpoint and persists it", async () => {
    const hipfire = new FakeAdapter({ pullModel: hipfire9b }, "hipfire");
    const saved: ModelFacts[] = [];
    const manager = makeManager(hipfire, {
      fetch: hipfireEvidenceFetch([]),
      saveModelFacts: (facts) => saved.push(...facts),
    });
    const model = await manager.pull({ engine: "hipfire", reference: "qwen3.5:9b" });
    expect(model.kv).toEqual({ layers: 8, kvHeads: 4, headDim: 256 });
    expect(model.trainedMaxContext).toBe(262144);
    expect(saved.some((fact) => fact.modelId === "qwen3.5:9b" && fact.kv?.layers === 8)).toBe(true);
  });

  test("installed Hipfire geometry survives a Worker restart without a hub lookup", async () => {
    const kv = { layers: 8, kvHeads: 4, headDim: 256 };
    const saved: ModelFacts[] = [];
    const calls: string[] = [];
    const hipfire = new FakeAdapter(
      { models: [{ ...hipfire9b, kv, trainedMaxContext: 262144 }] },
      "hipfire",
    );
    await makeManager(hipfire, {
      fetch: hipfireEvidenceFetch(calls),
      saveModelFacts: (facts) => saved.push(...facts),
    }).snapshot();
    const restarted = makeManager(new FakeAdapter({ models: [hipfire9b] }, "hipfire"), {
      loadModelFacts: async () => saved,
      fetch: hipfireEvidenceFetch(calls),
    });
    const model = (await restarted.snapshot()).models.find((entry) => entry.engine === "hipfire");
    expect(model).toMatchObject({ kv, trainedMaxContext: 262144 });
    expect(calls).toEqual([]);
  });

  test("a snapshot learns missing Hipfire evidence once and persists it", async () => {
    const calls: string[] = [];
    const saved: ModelFacts[] = [];
    const hipfire = new FakeAdapter({ models: [hipfire9b] }, "hipfire");
    const manager = makeManager(hipfire, {
      fetch: hipfireEvidenceFetch(calls),
      saveModelFacts: (facts) => saved.push(...facts),
    });
    const first = (await manager.snapshot()).models.find((entry) => entry.engine === "hipfire");
    expect(first?.kv).toEqual({ layers: 8, kvHeads: 4, headDim: 256 });
    expect(first?.trainedMaxContext).toBe(262144);
    expect(calls.length).toBeGreaterThan(0);
    expect(saved.some((fact) => fact.modelId === "qwen3.5:9b" && fact.kv?.layers === 8)).toBe(true);
    // Learned facts now carry the evidence: the next snapshot fetches nothing more.
    const afterFirst = calls.length;
    await manager.snapshot();
    expect(calls).toHaveLength(afterFirst);
  });

  test("a path-less Hipfire model still learns evidence from its tag-derived repository", async () => {
    // Listings from some Hipfire builds carry no store path: derivation must fall back
    // to the tag's family-size stem (`qwen3.5:9b-mq6` → `hipfire-models/qwen3.5-9b`)
    // instead of silently never learning, which left estimates weights-only.
    const tagOnly: ModelInfo = { ...hipfire9b, modelId: "qwen3.5:9b-mq6", storePath: undefined };
    const hipfire = new FakeAdapter({ models: [tagOnly] }, "hipfire");
    const manager = makeManager(hipfire, { fetch: hipfireEvidenceFetch([]) });
    const model = (await manager.snapshot()).models.find((entry) => entry.engine === "hipfire");
    expect(model?.kv).toEqual({ layers: 8, kvHeads: 4, headDim: 256 });
    expect(model?.trainedMaxContext).toBe(262144);
  });

  test("a path-less Hipfire model addressed by file name learns evidence from its file stem", async () => {
    const fileNamed: ModelInfo = {
      ...hipfire9b,
      modelId: "qwen3.5-9b.mq6",
      storePath: undefined,
    };
    const hipfire = new FakeAdapter({ models: [fileNamed] }, "hipfire");
    const manager = makeManager(hipfire, { fetch: hipfireEvidenceFetch([]) });
    const model = (await manager.snapshot()).models.find((entry) => entry.engine === "hipfire");
    expect(model?.kv).toEqual({ layers: 8, kvHeads: 4, headDim: 256 });
    expect(model?.trainedMaxContext).toBe(262144);
  });

  test("an unreadable base checkpoint leaves Hipfire evidence unknown without failing the snapshot", async () => {
    const hipfire = new FakeAdapter({ models: [hipfire9b] }, "hipfire");
    const manager = makeManager(hipfire, {
      fetch: (async () => new Response("no", { status: 404 })) as unknown as typeof fetch,
    });
    const model = (await manager.snapshot()).models.find((entry) => entry.engine === "hipfire");
    expect(model?.kv).toBeUndefined();
    expect(model?.trainedMaxContext).toBeUndefined();
  });

  test("a hardware snapshot rides along; absent hardware stays absent", async () => {
    const withHardware = makeManager(new FakeAdapter(), {
      hardware: async () => ({ vramBytes: 24_000, freeRamBytes: 60_000 }),
    });
    expect((await withHardware.snapshot()).hardware).toEqual({
      vramBytes: 24_000,
      freeRamBytes: 60_000,
    });
    const without = makeManager(new FakeAdapter(), { hardware: async () => null });
    expect((await without.snapshot()).hardware).toBeUndefined();
  });
});
