import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import type { EngineAdapter, EngineId, ModelInfo } from "../types.js";
import {
  dropReference,
  hashFile,
  indexEngineStores,
  planImport,
  type DigestIndex,
} from "./digest.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "local-ai-digest-"));
  tempDirs.push(dir);
  return dir;
}

function sha256Hex(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Minimal adapter stub whose listing is the given models; lifecycle methods are inert. */
function fakeAdapter(id: EngineId, models: ModelInfo[]): EngineAdapter {
  const model = models[0] ?? {
    engine: id,
    modelId: "none",
    capabilities: [],
    capabilitiesKnown: false,
    state: "unloaded" as const,
  };
  return {
    id,
    detect: async () => ({ engine: id, available: true }),
    capabilityMatrix: () => ({ engine: id, formats: ["gguf"], unloadSupport: "unsupported" }),
    list: async () => models,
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
}

function fakeAdapters(ollamaModels: ModelInfo[]): Record<EngineId, EngineAdapter> {
  return {
    "docker-model-runner": fakeAdapter("docker-model-runner", []),
    "vllm-docker": fakeAdapter("vllm-docker", []),
    ollama: fakeAdapter("ollama", ollamaModels),
    hipfire: fakeAdapter("hipfire", []),
    "custom-image": fakeAdapter("custom-image", []),
  };
}

const WEIGHTS = "abc";
const WEIGHTS_DIGEST = sha256Hex(WEIGHTS);
const BLOB_DIGEST = "a".repeat(64);

async function buildFixture(): Promise<{ root: string; repoDir: string }> {
  const root = await makeTempDir();
  await writeFile(join(root, "weights.gguf"), WEIGHTS);
  await mkdir(join(root, "blobs"), { recursive: true });
  // The blob's filename states a digest its content does not hash to: trusting the name
  // (not re-hashing) is the Ollama-layout behavior under test.
  await writeFile(join(root, "blobs", BLOB_DIGEST), "hello");
  await mkdir(join(root, "incomplete"), { recursive: true });
  await writeFile(join(root, "incomplete", "partial.gguf"), "partial");
  const repoDir = join(root, "repo");
  await mkdir(repoDir, { recursive: true });
  await writeFile(join(repoDir, "model.safetensors"), "tensor-bytes");
  await writeFile(join(repoDir, "config.json"), "{}");
  return { root, repoDir };
}

describe("hashFile", () => {
  test("streams the sha256 of the file content", async () => {
    const root = await makeTempDir();
    const path = join(root, "data.bin");
    await writeFile(path, WEIGHTS);
    expect(await hashFile(path)).toBe(WEIGHTS_DIGEST);
  });
});

describe("indexEngineStores", () => {
  test("indexes adapter digests, blob filenames, loose hashes, and filesets", async () => {
    const { root, repoDir } = await buildFixture();
    const listed: ModelInfo = {
      engine: "ollama",
      modelId: "m1",
      name: "weights",
      digest: WEIGHTS_DIGEST,
      sizeBytes: WEIGHTS.length,
      capabilities: [],
      capabilitiesKnown: false,
      state: "unloaded",
    };
    const index = await indexEngineStores({
      adapters: fakeAdapters([listed]),
      roots: [{ engine: "ollama", root, relocatable: true }],
    });

    // Engine-exposed digest, patched to the same-size/name-matched loose file, deduped to one.
    const weightsEntries = index.byDigest.get(WEIGHTS_DIGEST) ?? [];
    expect(weightsEntries).toHaveLength(1);
    expect(weightsEntries[0]?.path).toBe(join(root, "weights.gguf"));
    expect(weightsEntries[0]?.refs).toEqual(["ollama:m1"]);

    // Blob filename is the digest: content "hello" would hash elsewhere, and must not.
    const blobEntries = index.byDigest.get(BLOB_DIGEST) ?? [];
    expect(blobEntries).toHaveLength(1);
    expect(blobEntries[0]?.path).toBe(join(root, "blobs", BLOB_DIGEST));
    expect(sha256Hex("hello")).not.toBe(BLOB_DIGEST);

    // Staged bytes under incomplete/ are never indexed as weights.
    const allPaths = [...index.byDigest.values()].flat().map((entry) => entry.path);
    expect(allPaths.some((path) => path.includes("incomplete"))).toBe(false);
    expect(allPaths.some((path) => path.includes("partial.gguf"))).toBe(false);

    // Repository fileset: sha256 over sorted `name:sha256:size` lines of weight/config files.
    const expectedFileset = createHash("sha256")
      .update(`config.json:${sha256Hex("{}")}:2\n`)
      .update(`model.safetensors:${sha256Hex("tensor-bytes")}:12\n`)
      .digest("hex");
    expect(index.filesetDigests?.get(repoDir)).toBe(expectedFileset);
    const filesetEntries = index.byDigest.get(expectedFileset) ?? [];
    expect(filesetEntries).toHaveLength(1);
    expect(filesetEntries[0]?.path).toBe(repoDir);
  });

  test("a bundle whose model files are symlinks to blobs still gets a fileset digest", async () => {
    const root = await makeTempDir();
    await mkdir(join(root, "blobs"), { recursive: true });
    await writeFile(join(root, "blobs", "tensorblob"), "tensor-bytes");
    const bundleDir = join(root, "bundles", "sha256", "manifestdigest", "model");
    await mkdir(bundleDir, { recursive: true });
    await symlink(join(root, "blobs", "tensorblob"), join(bundleDir, "model.safetensors"));
    await writeFile(join(bundleDir, "config.json"), "{}");
    // A dangling symlink and a directory symlink contribute nothing (and cannot loop the walk).
    await symlink(join(root, "missing"), join(bundleDir, "dangling.safetensors"));
    await symlink(root, join(bundleDir, "loop"), "dir").catch(() => undefined);

    const index = await indexEngineStores({
      adapters: fakeAdapters([]),
      roots: [{ engine: "docker-model-runner", root, relocatable: true }],
    });
    const expectedFileset = createHash("sha256")
      .update(`config.json:${sha256Hex("{}")}:2\n`)
      .update(`model.safetensors:${sha256Hex("tensor-bytes")}:12\n`)
      .digest("hex");
    expect(index.filesetDigests?.get(bundleDir)).toBe(expectedFileset);
    const plan = await planImport(index, {
      digest: expectedFileset,
      targetEngine: "vllm-docker",
    });
    expect(plan.found).toBe(true);
    expect(plan.sourceEngine).toBe("docker-model-runner");
    expect(plan.sourcePath).toBe(bundleDir);
  });
});

describe("planImport", () => {
  test("same name with a different digest is not found", async () => {
    const { root } = await buildFixture();
    const index = await indexEngineStores({
      adapters: fakeAdapters([]),
      roots: [{ engine: "ollama", root, relocatable: true }],
    });
    const plan = await planImport(index, {
      digest: sha256Hex("different-bytes"),
      targetEngine: "vllm-docker",
      targetRoot: root,
    });
    expect(plan.found).toBe(false);
    expect(plan.addedBytes).toBe(0);
  });

  test("cross-filesystem vLLM import counts the full copy; same-filesystem counts zero", async () => {
    const { root } = await buildFixture();
    const index = await indexEngineStores({
      adapters: fakeAdapters([]),
      roots: [{ engine: "ollama", root, relocatable: true }],
    });

    const cross = await planImport(index, {
      digest: WEIGHTS_DIGEST,
      targetEngine: "vllm-docker",
      targetRoot: join(root, "elsewhere"),
      sameFilesystem: async () => false,
    });
    expect(cross.found).toBe(true);
    expect(cross.sourceEngine).toBe("ollama");
    expect(cross.crossFilesystem).toBe(true);
    expect(cross.requiresCopy).toBe(true);
    expect(cross.addedBytes).toBe(WEIGHTS.length);

    const same = await planImport(index, {
      digest: WEIGHTS_DIGEST,
      targetEngine: "vllm-docker",
      targetRoot: join(root, "elsewhere"),
      sameFilesystem: async () => true,
    });
    expect(same.addedBytes).toBe(0);
    expect(same.requiresCopy).toBe(false);

    // Engines with their own store copy always pay the full size.
    const ollamaPlan = await planImport(index, {
      digest: WEIGHTS_DIGEST,
      targetEngine: "docker-model-runner",
      targetRoot: join(root, "elsewhere"),
      sameFilesystem: async () => true,
    });
    expect(ollamaPlan.addedBytes).toBe(WEIGHTS.length);
    expect(ollamaPlan.requiresCopy).toBe(true);
  });

  test("a fileset digest resolves through a directory its adapter described by another digest", async () => {
    const { root, repoDir } = await buildFixture();
    const listed: ModelInfo = {
      engine: "docker-model-runner",
      modelId: "hf.co/owner/repo",
      digest: "f".repeat(64),
      sizeBytes: 14,
      storePath: repoDir,
      capabilities: [],
      capabilitiesKnown: false,
      state: "unloaded",
    };
    const adapters: Record<EngineId, EngineAdapter> = {
      "docker-model-runner": fakeAdapter("docker-model-runner", [listed]),
      "vllm-docker": fakeAdapter("vllm-docker", []),
      ollama: fakeAdapter("ollama", []),
      hipfire: fakeAdapter("hipfire", []),
      "custom-image": fakeAdapter("custom-image", []),
    };
    const index = await indexEngineStores({
      adapters,
      roots: [{ engine: "docker-model-runner", root, relocatable: false }],
    });
    const expectedFileset = createHash("sha256")
      .update(`config.json:${sha256Hex("{}")}:2\n`)
      .update(`model.safetensors:${sha256Hex("tensor-bytes")}:12\n`)
      .digest("hex");
    // The adapter's manifest digest shadows the fileset in byDigest…
    expect(index.byDigest.get(expectedFileset)).toBeUndefined();
    // …but planning by fileset still finds the bundle directory.
    const plan = await planImport(index, {
      digest: expectedFileset,
      targetEngine: "vllm-docker",
      targetRoot: root,
    });
    expect(plan).toMatchObject({
      found: true,
      sourceEngine: "docker-model-runner",
      sourcePath: repoDir,
      addedBytes: 0,
      requiresCopy: false,
    });
  });

  test("hipfire refuses a non-hipfire source instead of claiming byte-identity", async () => {
    const { root } = await buildFixture();
    const index = await indexEngineStores({
      adapters: fakeAdapters([]),
      roots: [{ engine: "ollama", root, relocatable: true }],
    });
    const plan = await planImport(index, {
      digest: WEIGHTS_DIGEST,
      targetEngine: "hipfire",
      targetRoot: root,
    });
    expect(plan.found).toBe(false);
    expect(plan.refused).toBe("format-not-identical");
  });
});

describe("dropReference", () => {
  test("shared bytes survive until the last reference is dropped, input untouched", () => {
    const entry = {
      digest: "d1",
      engine: "ollama" as EngineId,
      path: "/store/weights.gguf",
      sizeBytes: 3,
      refs: ["ollama:m1", "vllm-docker:m1"],
    };
    const index: DigestIndex = { byDigest: new Map([["d1", [entry]]]) };

    const afterFirst = dropReference(index, "ollama:m1");
    expect(afterFirst.orphaned).toEqual([]);
    expect(afterFirst.index.byDigest.get("d1")?.[0]?.refs).toEqual(["vllm-docker:m1"]);
    // The original index is not mutated.
    expect(index.byDigest.get("d1")?.[0]?.refs).toEqual(["ollama:m1", "vllm-docker:m1"]);

    const afterLast = dropReference(afterFirst.index, "vllm-docker:m1");
    expect(afterLast.orphaned).toHaveLength(1);
    expect(afterLast.orphaned[0]?.digest).toBe("d1");
    expect(afterLast.index.byDigest.has("d1")).toBe(false);
  });
});
