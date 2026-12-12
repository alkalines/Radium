import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { LocalAiError } from "../errors.js";
import type {
  EngineAdapter,
  EngineId,
  ModelInfo,
  RelocateRequest,
  StoreRootInfo,
} from "../types.js";
import {
  detectStoreRoots,
  directoryBytes,
  ensureStagedDir,
  promoteStaged,
  relocateStore,
  relocateWithAdapter,
  sameFilesystem,
} from "./roots.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "local-ai-roots-"));
  tempDirs.push(dir);
  return dir;
}

interface FakeOptions {
  root?: string;
  relocatable?: boolean;
  throwOnStoreRoot?: boolean;
  listHasModel?: boolean;
  modelPath?: string;
  nativeRelocate?: boolean;
}

/** A recording adapter stub; the real engines are covered by their own suites. */
class FakeAdapter implements EngineAdapter {
  readonly id: EngineId;
  readonly sequence: string[] = [];
  readonly nativeRelocateRequests: RelocateRequest[] = [];
  stopCalls = 0;
  closeCalls = 0;
  relocateStore?: EngineAdapter["relocateStore"];

  constructor(
    id: EngineId,
    private readonly options: FakeOptions = {},
  ) {
    this.id = id;
    if (options.nativeRelocate) {
      this.relocateStore = async (request) => {
        this.sequence.push("relocateStore");
        this.nativeRelocateRequests.push(request);
      };
    }
  }

  private makeModel(storePath?: string): ModelInfo {
    return {
      engine: this.id,
      modelId: "m1",
      capabilities: [],
      capabilitiesKnown: false,
      state: "unloaded",
      storePath,
    };
  }

  async detect() {
    return { engine: this.id, available: true };
  }

  capabilityMatrix() {
    return { engine: this.id, formats: ["gguf"], unloadSupport: "unsupported" as const };
  }

  async list(): Promise<ModelInfo[]> {
    this.sequence.push("list");
    return this.options.listHasModel === false ? [] : [this.makeModel(this.options.modelPath)];
  }

  async inspect(modelId: string): Promise<ModelInfo | null> {
    this.sequence.push("inspect");
    return modelId === "m1" && this.options.modelPath
      ? this.makeModel(this.options.modelPath)
      : null;
  }

  async pull(): Promise<ModelInfo> {
    return this.makeModel(this.options.modelPath);
  }

  async remove(): Promise<void> {}

  async load(): Promise<ModelInfo> {
    return this.makeModel(this.options.modelPath);
  }

  async unload(): Promise<ModelInfo> {
    return this.makeModel(this.options.modelPath);
  }

  async start(): Promise<ModelInfo | null> {
    return this.makeModel(this.options.modelPath);
  }

  async stop(): Promise<ModelInfo | null> {
    this.sequence.push("stop");
    this.stopCalls += 1;
    return this.makeModel(this.options.modelPath);
  }

  async health(): Promise<boolean> {
    return true;
  }

  async tailLog(): Promise<string[]> {
    return [];
  }

  async storeRoot(): Promise<StoreRootInfo> {
    this.sequence.push("storeRoot");
    if (this.options.throwOnStoreRoot) throw new Error("boom");
    return {
      engine: this.id,
      root: this.options.root,
      relocatable: this.options.relocatable ?? true,
    };
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
  }
}

function fakeAdapters(subject: FakeAdapter): Record<EngineId, EngineAdapter> {
  const adapters: Record<EngineId, EngineAdapter> = {
    "docker-model-runner": new FakeAdapter("docker-model-runner"),
    "vllm-docker": new FakeAdapter("vllm-docker"),
    ollama: new FakeAdapter("ollama"),
    hipfire: new FakeAdapter("hipfire"),
    "custom-image": new FakeAdapter("custom-image"),
  };
  adapters[subject.id] = subject;
  return adapters;
}

describe("detectStoreRoots", () => {
  test("isolates an adapter whose storeRoot throws", async () => {
    const broken = new FakeAdapter("ollama", { throwOnStoreRoot: true });
    const roots = await detectStoreRoots(fakeAdapters(broken));
    expect(roots).toHaveLength(5);
    expect(roots.find((root) => root.engine === "ollama")).toEqual({
      engine: "ollama",
      relocatable: false,
    });
    expect(roots.find((root) => root.engine === "hipfire")?.relocatable).toBe(true);
  });
});

describe("staged promotion and byte accounting", () => {
  test("ensureStagedDir creates incomplete/ and promoteStaged renames within a filesystem", async () => {
    const root = await makeTempDir();
    const stagedDir = await ensureStagedDir(root);
    expect(stagedDir).toBe(join(root, "incomplete"));
    const stagedFile = join(stagedDir, "model.gguf.part");
    await writeFile(stagedFile, "weights");
    const dest = join(root, "model.gguf");
    await promoteStaged(stagedFile, dest);
    expect(await readFile(dest, "utf8")).toBe("weights");
    expect(existsSync(stagedFile)).toBe(false);
  });

  test("sameFilesystem agrees for siblings and directoryBytes is bounded", async () => {
    const root = await makeTempDir();
    const other = await makeTempDir();
    expect(await sameFilesystem(root, other)).toBe(true);
    await writeFile(join(root, "a.bin"), "1234");
    await mkdir(join(root, "sub"));
    await writeFile(join(root, "sub", "b.bin"), "123456");
    expect(await directoryBytes(root)).toBe(10);
    expect(await directoryBytes(root, 1)).toBeUndefined();
    expect(await directoryBytes(join(root, "missing"))).toBeUndefined();
  });
});

describe("relocateWithAdapter", () => {
  test("stops, moves only the located model bytes, and verifies via the listing", async () => {
    const parent = await makeTempDir();
    const fromRoot = join(parent, "from");
    const toRoot = join(parent, "to");
    await mkdir(join(fromRoot, "m1-dir"), { recursive: true });
    await writeFile(join(fromRoot, "m1-dir", "model.gguf"), "weights");
    await writeFile(join(fromRoot, "other.txt"), "keep-me");
    const adapter = new FakeAdapter("ollama", {
      root: fromRoot,
      modelPath: join(fromRoot, "m1-dir"),
    });

    await relocateWithAdapter({
      adapter,
      request: { engine: "ollama", modelId: "m1", fromRoot, toRoot },
      deps: {},
    });

    expect(adapter.stopCalls).toBe(1);
    expect(adapter.sequence.indexOf("stop")).toBeLessThan(adapter.sequence.lastIndexOf("list"));
    expect(await readFile(join(toRoot, "m1-dir", "model.gguf"), "utf8")).toBe("weights");
    expect(existsSync(join(fromRoot, "m1-dir", "model.gguf"))).toBe(false);
    expect(await readFile(join(fromRoot, "other.txt"), "utf8")).toBe("keep-me");
  });

  test("verification failure rolls back to the old copy and throws LOCAL_AI_FAILED", async () => {
    const parent = await makeTempDir();
    const fromRoot = join(parent, "from");
    const toRoot = join(parent, "to");
    await mkdir(join(fromRoot, "m1-dir"), { recursive: true });
    await writeFile(join(fromRoot, "m1-dir", "model.gguf"), "weights");
    const adapter = new FakeAdapter("ollama", {
      root: fromRoot,
      modelPath: join(fromRoot, "m1-dir"),
      listHasModel: false,
    });

    const failure = await relocateWithAdapter({
      adapter,
      request: { engine: "ollama", modelId: "m1", fromRoot, toRoot },
      deps: {},
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(LocalAiError);
    expect((failure as LocalAiError).code).toBe("LOCAL_AI_FAILED");
    expect(await readFile(join(fromRoot, "m1-dir", "model.gguf"), "utf8")).toBe("weights");
    expect(existsSync(join(toRoot, "m1-dir", "model.gguf"))).toBe(false);
  });

  test("a non-relocatable store is refused before stop or any move", async () => {
    const parent = await makeTempDir();
    const fromRoot = join(parent, "from");
    const toRoot = join(parent, "to");
    await mkdir(fromRoot, { recursive: true });
    await writeFile(join(fromRoot, "model.gguf"), "weights");
    const adapter = new FakeAdapter("docker-model-runner", {
      root: fromRoot,
      relocatable: false,
    });

    const failure = await relocateWithAdapter({
      adapter,
      request: { engine: "docker-model-runner", modelId: "m1", fromRoot, toRoot },
      deps: {},
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(LocalAiError);
    expect((failure as LocalAiError).code).toBe("LOCAL_AI_UNSUPPORTED");
    expect(adapter.stopCalls).toBe(0);
    expect(await readFile(join(fromRoot, "model.gguf"), "utf8")).toBe("weights");
    expect(existsSync(toRoot)).toBe(false);
  });
});

describe("relocateStore", () => {
  test("prefers the adapter native hook when the store is relocatable", async () => {
    const parent = await makeTempDir();
    const adapter = new FakeAdapter("ollama", { root: parent, nativeRelocate: true });
    const request: RelocateRequest = {
      engine: "ollama",
      fromRoot: parent,
      toRoot: join(parent, "elsewhere"),
    };
    await relocateStore(fakeAdapters(adapter), {}, request);
    expect(adapter.nativeRelocateRequests).toEqual([request]);
    expect(adapter.stopCalls).toBe(0);
  });

  test("refuses a non-relocatable store before calling the native hook", async () => {
    const parent = await makeTempDir();
    const adapter = new FakeAdapter("docker-model-runner", {
      root: parent,
      relocatable: false,
      nativeRelocate: true,
    });
    const failure = await relocateStore(
      fakeAdapters(adapter),
      {},
      {
        engine: "docker-model-runner",
        fromRoot: parent,
        toRoot: join(parent, "elsewhere"),
      },
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(LocalAiError);
    expect((failure as LocalAiError).code).toBe("LOCAL_AI_UNSUPPORTED");
    expect(adapter.nativeRelocateRequests).toEqual([]);
  });
});
