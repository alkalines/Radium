import { describe, expect, test } from "bun:test";

import { LocalAiError } from "./errors.js";
import { LocalAiManager } from "./manager.js";
import type {
  EngineAdapter,
  EngineId,
  LocalImportRequest,
  ModelInfo,
  StoreRootInfo,
} from "./types.js";

interface FakeOptions {
  models?: ModelInfo[];
  listThrows?: boolean;
  storeBytesSequence?: number[];
  importLocalImpl?: (request: LocalImportRequest) => Promise<ModelInfo>;
}

/** A recording adapter stub; engine mechanics are covered by each adapter's own suite. */
class FakeAdapter implements EngineAdapter {
  readonly id: EngineId;
  pullCalls = 0;
  unloadCalls: string[] = [];
  closeCalls = 0;
  importLocal?: EngineAdapter["importLocal"];

  constructor(options: FakeOptions = {}, id: EngineId = "ollama") {
    this.id = id;
    this.options = options;
    if (options.importLocalImpl) {
      const impl = options.importLocalImpl;
      this.importLocal = async (request) => impl(request);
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
    return { engine: this.id, formats: ["gguf"], unloadSupport: "native" as const };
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
    return this.makeModel();
  }

  async remove(): Promise<void> {}

  async load(): Promise<ModelInfo> {
    return { ...this.makeModel(), state: "loaded" };
  }

  async unload(modelId: string): Promise<ModelInfo> {
    this.unloadCalls.push(modelId);
    return { ...this.makeModel(modelId), state: "unloaded" };
  }

  async start(): Promise<ModelInfo | null> {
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

function makeManager(subject: FakeAdapter, extra: { fetch?: typeof fetch } = {}): LocalAiManager {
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
});

describe("LocalAiManager residency", () => {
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
