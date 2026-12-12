import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  presetDeclarations,
  presetLaunchForVendor,
  UNLIMITED_OCR_PRESET,
  type ModelPreset,
} from "../presets.js";
import { LocalAiError } from "../errors.js";
import { createEngineAdapters } from "../registry.js";
import type { CustomImageDeclaration, LocalAiDeps, PrivilegedRunner } from "../types.js";
import {
  createCustomImageAdapter,
  parseCustomImageDeclarations,
  renderCustomArgv,
} from "./custom.js";
import {
  createStubDocker,
  stubDockerArgsInclude,
  stubDockerCommand,
  type StubDocker,
} from "./stub-docker.js";

const SECRET = "s3cr3t-host-value";

interface StubServer {
  url: string;
  port: number;
  requests: string[];
  close(): Promise<void>;
}

/** A real loopback HTTP server on a free port, answering by status-per-path. */
async function startStubServer(statusFor: (path: string) => number): Promise<StubServer> {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    const path = request.url ?? "/";
    requests.push(path);
    response.statusCode = statusFor(path);
    response.end("stub");
  });
  const listening = Promise.withResolvers<void>();
  server.once("error", listening.reject);
  server.listen(0, "127.0.0.1", () => listening.resolve());
  await listening.promise;
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("stub server has no port");
  const port = (address as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    requests,
    async close() {
      const closed = Promise.withResolvers<void>();
      server.close(() => closed.resolve());
      await closed.promise;
    },
  };
}

function declaration(
  port: number,
  extra: Partial<CustomImageDeclaration> = {},
): CustomImageDeclaration {
  return {
    id: "ocr-local",
    image: "example/ocr:1",
    argv: ["--serve"],
    port,
    healthPath: "/readyz",
    capabilities: ["ocr"],
    envNames: ["OCR_SECRET_TOKEN"],
    endpointKind: "custom",
    ...extra,
  };
}

/** Run `run` against a fresh temp state directory, removing it after (pass or fail). */
async function withStateDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "radium-custom-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The Unlimited-OCR weights fixture under a state dir's HF cache, plus an unrelated sibling. */
async function writePresetWeights(dir: string): Promise<{ entry: string; lock: string }> {
  const entry = join(dir, "hf-cache", "hub", "models--baidu--Unlimited-OCR");
  const lock = join(dir, "hf-cache", "hub", ".locks", "models--baidu--Unlimited-OCR");
  const sibling = join(dir, "hf-cache", "hub", "models--other--thing");
  await mkdir(join(entry, "snapshots", "abc"), { recursive: true });
  await writeFile(join(entry, "snapshots", "abc", "model.safetensors"), "weights", "utf8");
  await mkdir(lock, { recursive: true });
  await writeFile(join(lock, "lock"), "", "utf8");
  await mkdir(sibling, { recursive: true });
  await writeFile(join(sibling, "keep"), "keep", "utf8");
  return { entry, lock };
}

function makeAdapter(stub: StubDocker, extra: LocalAiDeps = {}) {
  return createCustomImageAdapter({
    process: stub.process,
    which: stub.which,
    env: { OCR_SECRET_TOKEN: SECRET },
    ...extra,
  });
}

describe("parseCustomImageDeclarations", () => {
  test("keeps valid entries, defaults envNames/endpointKind, skips invalid ones", () => {
    const parsed = parseCustomImageDeclarations([
      declaration(9001),
      {
        id: "second",
        image: "img:2",
        argv: [],
        port: 9002,
        healthPath: "/h",
        capabilities: ["chat", "ocr", "ocr"],
      },
      { id: "no-port", image: "img", argv: [], healthPath: "/h", capabilities: ["ocr"] },
      {
        id: "bad-port",
        image: "img",
        argv: [],
        port: "9003",
        healthPath: "/h",
        capabilities: ["ocr"],
      },
      {
        id: "bad-capability",
        image: "img",
        argv: [],
        port: 9004,
        healthPath: "/h",
        capabilities: ["telepathy"],
      },
      {
        id: "bad-argv",
        image: "img",
        argv: ["ok", 7],
        port: 9005,
        healthPath: "/h",
        capabilities: ["ocr"],
      },
      {
        id: "bad-envname",
        image: "img",
        argv: [],
        port: 9006,
        healthPath: "/h",
        capabilities: ["ocr"],
        envNames: ["NOT A NAME"],
      },
      "nonsense",
      null,
    ]);
    expect(parsed.map((entry) => entry.id)).toEqual(["ocr-local", "second"]);
    expect(parsed[1]).toEqual({
      id: "second",
      image: "img:2",
      argv: [],
      port: 9002,
      healthPath: "/h",
      capabilities: ["chat", "ocr"],
      envNames: [],
      endpointKind: "custom",
    });
  });

  test("accepts an { images: [...] } wrapper and rejects non-objects", () => {
    expect(parseCustomImageDeclarations({ images: [declaration(9100)] })).toHaveLength(1);
    expect(parseCustomImageDeclarations(42)).toEqual([]);
    expect(parseCustomImageDeclarations(null)).toEqual([]);
  });
});

describe("custom-image detection", () => {
  test("docker missing reports docker-unavailable", async () => {
    const stub = createStubDocker();
    const adapter = createCustomImageAdapter({
      process: stub.process,
      which: () => null,
      customImages: [declaration(9200)],
    });
    await expect(adapter.detect()).resolves.toMatchObject({
      engine: "custom-image",
      available: false,
      reason: "docker-unavailable",
      unloadSupport: "stop-mapped",
    });
  });

  test("docker present but socket refuses this account reports docker-permission-denied", async () => {
    const stub = createStubDocker();
    stub.on(stubDockerCommand("version"), {
      exitCode: 1,
      stderr:
        'permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock: Get "http://%2Fvar%2Frun%2Fdocker.sock/v1.47/version": dial unix /var/run/docker.sock: connect: permission denied',
    });
    const adapter = makeAdapter(stub, { customImages: [declaration(9202)] });
    await expect(adapter.detect()).resolves.toMatchObject({
      engine: "custom-image",
      available: false,
      reason: "docker-permission-denied",
    });
  });

  test("docker present reports available with version and the state store root", async () => {
    const stub = createStubDocker();
    const adapter = makeAdapter(stub, {
      customImages: [declaration(9201)],
      stateDirectory: "/tmp/radium-custom-test",
    });
    await expect(adapter.detect()).resolves.toMatchObject({
      engine: "custom-image",
      available: true,
      version: "27.0.0",
      storeRoot: "/tmp/radium-custom-test",
    });
    expect(adapter.capabilityMatrix()).toEqual({
      engine: "custom-image",
      formats: ["custom"],
      unloadSupport: "stop-mapped",
    });
    await expect(adapter.storeRoot()).resolves.toEqual({
      engine: "custom-image",
      root: "/tmp/radium-custom-test",
      relocatable: true,
    });
  });
});

describe("custom-image preset listing", () => {
  test("a preset whose image is absent is not listed until the image is present", async () => {
    const stub = createStubDocker();
    stub.on(
      (call) => call.args[0] === "image",
      () => ({ stdout: "", stderr: "No such image", exitCode: 1 }),
    );
    const adapter = makeAdapter(stub, { customImages: presetDeclarations() });
    const absent = await adapter.list();
    expect(absent.some((model) => model.modelId === "unlimited-ocr")).toBe(false);
    expect(stub.calls.some((call) => call.args[0] === "image")).toBe(true);

    const presentStub = createStubDocker();
    const presentAdapter = makeAdapter(presentStub, { customImages: presetDeclarations() });
    const present = await presentAdapter.list();
    expect(present.find((model) => model.modelId === "unlimited-ocr")).toMatchObject({
      engine: "custom-image",
      state: "unloaded",
      capabilities: ["ocr"],
    });
  });

  test("a machine-local declaration always lists even when its image is absent", async () => {
    const stub = createStubDocker();
    stub.on(
      (call) => call.args[0] === "image",
      () => ({ stdout: "", stderr: "No such image", exitCode: 1 }),
    );
    const adapter = makeAdapter(stub, { customImages: [declaration(9300)] });
    const models = await adapter.list();
    expect(models.some((model) => model.modelId === "ocr-local")).toBe(true);
  });
});

describe("preset vendor resolution", () => {
  const recipe: ModelPreset = {
    ...declaration(9000),
    description: "test recipe",
    gpuFlags: ["--gpus=all"],
    gpuVendor: "nvidia",
    vendorVariants: { amd: { image: "rocm/example:1", gpuFlags: ["--gpus=all"] } },
  };

  test("the matching vendor and unknown detection keep the base recipe unblocked", () => {
    expect(presetLaunchForVendor(recipe, "nvidia")).toMatchObject({ blocked: false });
    expect(presetLaunchForVendor(recipe, "nvidia").image).toBe(recipe.image);
    expect(presetLaunchForVendor(recipe, "unknown")).toMatchObject({ blocked: false });
    expect(presetLaunchForVendor(recipe, "unknown").image).toBe(recipe.image);
  });

  test("a variant for the detected vendor substitutes its image", () => {
    const launch = presetLaunchForVendor(recipe, "amd");
    expect(launch).toMatchObject({ image: "rocm/example:1", blocked: false });
    expect(launch.gpuFlags).toEqual(["--gpus=all"]);
  });

  test("a known mismatch with no variant is blocked", () => {
    expect(presetLaunchForVendor(recipe, "intel").blocked).toBe(true);
  });

  test("the Unlimited-OCR preset requires NVIDIA", () => {
    expect(UNLIMITED_OCR_PRESET.gpuVendor).toBe("nvidia");
    expect(presetLaunchForVendor(UNLIMITED_OCR_PRESET, "amd").blocked).toBe(true);
    expect(presetLaunchForVendor(UNLIMITED_OCR_PRESET, "nvidia").blocked).toBe(false);
  });
});

describe("custom-image start", () => {
  test("launches the declared argv with loopback port and host env, health via declared path", async () => {
    const server = await startStubServer((path) => (path === "/readyz" ? 200 : 404));
    try {
      const stub = createStubDocker();
      const adapter = makeAdapter(stub, { customImages: [declaration(server.port)] });
      const info = await adapter.start("ocr-local");
      const run = stub.calls.find((call) => call.args[0] === "run");
      expect(run?.args).toEqual([
        "run",
        "-d",
        "--name",
        "radium-custom-ocr-local",
        "-p",
        `127.0.0.1:${server.port}:${server.port}`,
        "-e",
        `OCR_SECRET_TOKEN=${SECRET}`,
        "example/ocr:1",
        "--serve",
      ]);
      expect(server.requests).toEqual(["/readyz"]);
      expect(info).toMatchObject({
        engine: "custom-image",
        modelId: "ocr-local",
        state: "loaded",
        capabilities: ["ocr"],
        capabilitiesKnown: true,
      });
      expect(info?.endpoint).toEqual({
        url: `http://127.0.0.1:${server.port}`,
        kind: "custom",
      });
      // The secret reaches only the spawned docker CLI argv above — never returned shapes.
      expect(JSON.stringify(info)).not.toContain(SECRET);
    } finally {
      await server.close();
    }
  });

  test("a declared env name with no host value fails the start before any docker run", async () => {
    const stub = createStubDocker();
    const adapter = makeAdapter(stub, {
      customImages: [declaration(9300, { envNames: ["MISSING_TOKEN"] })],
      env: {},
    });
    await expect(adapter.start("ocr-local")).rejects.toThrow("LOCAL_AI_FAILED");
    expect(stub.calls.some((call) => call.args[0] === "run")).toBe(false);
  });

  test("a preset needing another vendor fails unsupported before any container exists", async () => {
    const stub = createStubDocker();
    const adapter = makeAdapter(stub, {
      customImages: presetDeclarations(),
      hardware: async () => ({
        devices: [{ index: 0, vendor: "AMD", vramTotalBytes: 1024 }],
      }),
    });
    await expect(adapter.start("unlimited-ocr")).rejects.toThrow("LOCAL_AI_UNSUPPORTED");
    expect(stub.calls.some((call) => call.args[0] === "run")).toBe(false);
  });

  test("an operator override under a preset id launches verbatim on mismatched hardware", async () => {
    const server = await startStubServer((path) => (path === "/readyz" ? 200 : 404));
    try {
      const stub = createStubDocker();
      const adapter = makeAdapter(stub, {
        customImages: [
          declaration(server.port, {
            id: "unlimited-ocr",
            image: "example/custom-ocr:1",
            envNames: [],
          }),
        ],
        hardware: async () => ({
          devices: [{ index: 0, vendor: "AMD", vramTotalBytes: 1024 }],
        }),
      });
      const info = await adapter.start("unlimited-ocr");
      expect(info?.state).toBe("loaded");
      const run = stub.calls.find((call) => call.args[0] === "run");
      expect(run?.args).toContain("example/custom-ocr:1");
    } finally {
      await server.close();
    }
  });

  test("a container that exits during startup fails the start promptly, not at the health deadline", async () => {
    const server = await startStubServer(() => 500);
    try {
      const stub = createStubDocker();
      // The launch itself succeeds; the container then exits before ever serving.
      stub.on(stubDockerCommand("inspect"), { stdout: "exited\n" });
      const adapter = makeAdapter(stub, { customImages: [declaration(server.port)] });
      const failure = await adapter.start("ocr-local").catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(LocalAiError);
      const localAiFailure = failure as LocalAiError;
      expect(localAiFailure.code).toBe("LOCAL_AI_FAILED");
      // No log output was stubbed: the excerpt carries the honest fallback explanation.
      expect(localAiFailure.detail?.join("\n")).toContain("never became healthy");
      expect(stub.calls.some((call) => call.args[0] === "inspect")).toBe(true);
      expect(server.requests.length).toBeGreaterThan(0);
    } finally {
      await server.close();
    }
  });

  test("a container that never becomes healthy fails with its own logs attached", async () => {
    const server = await startStubServer(() => 500);
    try {
      const stub = createStubDocker();
      stub.on(stubDockerCommand("inspect"), { stdout: "exited\n" });
      stub.on(stubDockerCommand("logs"), {
        stdout:
          "Traceback (most recent call last):\nValueError: model requires CUDA, no device found\n",
      });
      const adapter = makeAdapter(stub, { customImages: [declaration(server.port)] });
      const failure = await adapter.start("ocr-local").catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(LocalAiError);
      const localAiFailure = failure as LocalAiError;
      expect(localAiFailure.code).toBe("LOCAL_AI_FAILED");
      expect(localAiFailure.detail).toEqual([
        "Traceback (most recent call last):",
        "ValueError: model requires CUDA, no device found",
      ]);
      // The launched argv carried the host secret; the excerpt must never echo it back.
      expect(JSON.stringify(localAiFailure.detail)).not.toContain(SECRET);
    } finally {
      await server.close();
    }
  });

  test("a profile declaration starts without deps declarations and stays listed", async () => {
    const server = await startStubServer(() => 200);
    try {
      const stub = createStubDocker();
      const adapter = makeAdapter(stub);
      const profileDeclaration = declaration(server.port, { id: "profile-ocr" });
      const info = await adapter.start("profile-ocr", {
        profile: { engine: "custom-image", declaration: profileDeclaration },
      });
      expect(info?.state).toBe("loaded");
      const models = await adapter.list();
      expect(models.map((model) => model.modelId)).toContain("profile-ocr");
    } finally {
      await server.close();
    }
  });

  test("health() uses the declared health path on the declared port", async () => {
    const server = await startStubServer((path) => (path === "/readyz" ? 200 : 404));
    try {
      const stub = createStubDocker();
      const adapter = makeAdapter(stub, { customImages: [declaration(server.port)] });
      await expect(adapter.health()).resolves.toBe(true);
      expect(server.requests).toEqual(["/readyz"]);
    } finally {
      await server.close();
    }
  });
});

describe("custom-image list and lifecycle", () => {
  test("list maps docker state per declaration and never leaks secret values", async () => {
    const stub = createStubDocker();
    stub.on(stubDockerCommand("ps"), {
      stdout:
        "radium-custom-ocr-local Up 2 minutes\nradium-custom-chatty Exited (0) 1 minute ago\n",
    });
    const chatty = declaration(9401, {
      id: "chatty",
      endpointKind: "openai-compatible",
      capabilities: ["chat"],
      envNames: [],
    });
    const adapter = makeAdapter(stub, { customImages: [declaration(9400), chatty] });
    const models = await adapter.list();
    expect(models).toHaveLength(2);
    expect(models[0]).toMatchObject({
      modelId: "ocr-local",
      state: "loaded",
      capabilities: ["ocr"],
    });
    expect(models[0]?.endpoint).toEqual({ url: "http://127.0.0.1:9400", kind: "custom" });
    expect(models[1]).toMatchObject({
      modelId: "chatty",
      state: "stopped",
      capabilities: ["chat"],
    });
    expect(models[1]?.endpoint).toBeUndefined();
    expect(JSON.stringify(models)).not.toContain(SECRET);
  });

  test("an openai-compatible declaration reports its id as the upstream model id", async () => {
    const stub = createStubDocker();
    stub.on(stubDockerCommand("ps"), { stdout: "radium-custom-chatty Up 5 minutes\n" });
    const chatty = declaration(9500, {
      id: "chatty",
      endpointKind: "openai-compatible",
      capabilities: ["chat"],
      envNames: [],
    });
    const adapter = makeAdapter(stub, { customImages: [chatty] });
    const models = await adapter.list();
    expect(models[0]?.endpoint).toEqual({
      url: "http://127.0.0.1:9500",
      kind: "openai-compatible",
      upstreamModelId: "chatty",
    });
  });

  test("declarations with no container list as unloaded; stop issues docker stop", async () => {
    const stub = createStubDocker();
    const adapter = makeAdapter(stub, { customImages: [declaration(9600, { envNames: [] })] });
    const models = await adapter.list();
    expect(models[0]).toMatchObject({ modelId: "ocr-local", state: "unloaded" });
    const stopped = await adapter.stop("ocr-local");
    expect(stopped?.state).toBe("stopped");
    expect(stub.calls.map((call) => call.args)).toContainEqual(["stop", "radium-custom-ocr-local"]);
  });

  test("remove stops and deletes only the container; the declaration stays listed", async () => {
    const stub = createStubDocker();
    const adapter = makeAdapter(stub, { customImages: [declaration(9601, { envNames: [] })] });
    await adapter.remove("ocr-local");
    expect(stub.calls.map((call) => call.args)).toEqual([
      ["stop", "radium-custom-ocr-local"],
      ["rm", "radium-custom-ocr-local"],
    ]);
    const models = await adapter.list();
    expect(models).toHaveLength(1);
    expect(models[0]).toMatchObject({ modelId: "ocr-local", state: "unloaded" });
  });

  test("close stops containers this session started", async () => {
    const server = await startStubServer(() => 200);
    try {
      const stub = createStubDocker();
      const adapter = makeAdapter(stub, {
        customImages: [declaration(server.port, { envNames: [] })],
      });
      await adapter.start("ocr-local");
      stub.reset();
      await adapter.close();
      expect(stub.calls.map((call) => call.args)).toEqual([["stop", "radium-custom-ocr-local"]]);
    } finally {
      await server.close();
    }
  });

  test("pull and importLocal are honestly unsupported — the declaration is the unit", async () => {
    const stub = createStubDocker();
    const adapter = makeAdapter(stub, { customImages: [declaration(9602)] });
    await expect(adapter.pull({ reference: "anything" })).rejects.toThrow("LOCAL_AI_UNSUPPORTED");
    await expect(
      adapter.importLocal?.({ sourceDir: "/tmp/weights", digest: "b".repeat(64) }),
    ).rejects.toThrow("LOCAL_AI_UNSUPPORTED");
    expect(stub.calls).toHaveLength(0);
  });
});

describe("custom-image machine-local declarations file", () => {
  test("reads custom-images.json from the state directory; invalid JSON contributes nothing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "radium-custom-"));
    try {
      const stub = createStubDocker();
      await writeFile(
        join(dir, "custom-images.json"),
        JSON.stringify([declaration(9700, { id: "file-ocr", envNames: [] })]),
        "utf8",
      );
      const fromFile = makeAdapter(stub, { stateDirectory: dir });
      const models = await fromFile.list();
      expect(models.map((model) => model.modelId)).toEqual(["file-ocr"]);

      await writeFile(join(dir, "custom-images.json"), "{not json", "utf8");
      const fallback = makeAdapter(stub, {
        stateDirectory: dir,
        customImages: [declaration(9701, { id: "deps-ocr", envNames: [] })],
      });
      const afterCorruption = await fallback.list();
      expect(afterCorruption.map((model) => model.modelId)).toEqual(["deps-ocr"]);
      await expect(fallback.detect()).resolves.toMatchObject({ available: true });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("built-in presets", () => {
  test("Unlimited-OCR argv renders model, required flags, and profile context", () => {
    const argv = renderCustomArgv(UNLIMITED_OCR_PRESET, { contextLength: 8192 });
    expect(argv).toEqual([
      "baidu/Unlimited-OCR",
      "--trust-remote-code",
      "--logits_processors",
      "vllm.model_executor.models.unlimited_ocr:NGramPerReqLogitsProcessor",
      "--no-enable-prefix-caching",
      "--mm-processor-cache-gb",
      "0",
      "--max-model-len",
      "8192",
    ]);
    expect(UNLIMITED_OCR_PRESET.capabilities).toEqual(["ocr"]);
    expect(UNLIMITED_OCR_PRESET.trainedMaxContext).toBe(32768);
    expect(UNLIMITED_OCR_PRESET.kv).toEqual({ layers: 12, kvHeads: 10, headDim: 128 });
  });

  test("an unresolved context drops --max-model-len instead of rendering a dangling flag", () => {
    const declaration: CustomImageDeclaration = {
      ...UNLIMITED_OCR_PRESET,
      defaultContextLength: undefined,
    };
    const argv = renderCustomArgv(declaration, {});
    expect(argv).not.toContain("--max-model-len");
    expect(argv).not.toContain("{context}");
  });

  test("starting the preset publishes its container port with GPU flags and reports OCR facts", async () => {
    const server = await startStubServer((path) => (path === "/health" ? 200 : 404));
    try {
      const stub = createStubDocker();
      const adapter = makeAdapter(stub, {
        customImages: [{ ...UNLIMITED_OCR_PRESET, port: server.port, envNames: [] }],
      });
      const info = await adapter.start("unlimited-ocr", {
        profile: {
          engine: "custom-image",
          declaration: { ...UNLIMITED_OCR_PRESET, port: server.port, envNames: [] },
          contextLength: 16384,
        },
      });
      const run = stub.calls.find((call) => call.args[0] === "run");
      expect(run?.args).toContain("--gpus=all");
      expect(run?.args).toContain(`127.0.0.1:${server.port}:8000`);
      expect(run?.args).toContain("vllm/vllm-openai:unlimited-ocr");
      expect(run?.args?.slice(-2)).toEqual(["--max-model-len", "16384"]);
      expect(info).toMatchObject({
        modelId: "unlimited-ocr",
        name: "baidu/Unlimited-OCR (NVIDIA Only)",
        capabilities: ["ocr"],
        trainedMaxContext: 32768,
        state: "loaded",
      });
      expect(info?.endpoint?.url).toBe(`http://127.0.0.1:${server.port}/v1`);
      expect(info?.endpoint?.upstreamModelId).toBe("baidu/Unlimited-OCR");
    } finally {
      await server.close();
    }
  });

  test("a privileged preset install lists the preset at once, despite failing image inspection", async () => {
    const stub = createStubDocker();
    stub.on(stubDockerCommand("version"), {
      exitCode: 1,
      stderr:
        "permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock: dial unix /var/run/docker.sock: connect: permission denied",
    });
    stub.on(stubDockerArgsInclude("image", "inspect"), {
      exitCode: 1,
      stderr: "permission denied while trying to connect to the Docker daemon socket",
    });
    const runPrivileged: PrivilegedRunner = async () => ({ stdout: "", stderr: "", exitCode: 0 });
    const adapter = makeAdapter(stub, {
      customImages: [UNLIMITED_OCR_PRESET],
    });
    await expect(adapter.install?.({ modelId: "unlimited-ocr", runPrivileged })).resolves.toEqual({
      status: "installed",
    });
    const models = await adapter.list();
    expect(models.find((model) => model.modelId === "unlimited-ocr")).toMatchObject({
      name: "baidu/Unlimited-OCR (NVIDIA Only)",
      state: "unloaded",
    });
  });

  test("installing a preset that needs another vendor is unsupported and pulls nothing", async () => {
    const stub = createStubDocker();
    const adapter = makeAdapter(stub, {
      customImages: presetDeclarations(),
      hardware: async () => ({
        devices: [{ index: 0, vendor: "AMD", vramTotalBytes: 1024 }],
      }),
    });
    await expect(adapter.install?.({ modelId: "unlimited-ocr" })).rejects.toThrow(
      "LOCAL_AI_UNSUPPORTED",
    );
    expect(stub.calls.some((call) => call.args[0] === "pull")).toBe(false);
  });

  test("install pulls exactly the preset image", async () => {
    const stub = createStubDocker();
    const adapter = makeAdapter(stub, { customImages: [UNLIMITED_OCR_PRESET] });
    await expect(adapter.install?.({ modelId: "unlimited-ocr" })).resolves.toEqual({
      status: "installed",
    });
    expect(stub.calls.map((call) => call.args)).toContainEqual([
      "pull",
      "vllm/vllm-openai:unlimited-ocr",
    ]);
  });
});

describe("custom-image uninstall (preset deletion)", () => {
  test("uninstalling a pulled preset removes its container, image, and cached weights, then unlists it", async () => {
    await withStateDir(async (dir) => {
      const { entry, lock } = await writePresetWeights(dir);
      const stub = createStubDocker();
      // Image inspection always fails, so listing can only come from the session `pulled` mark —
      // which uninstall must forget (the existing privileged-pull test proves the mark lists).
      stub.on(stubDockerArgsInclude("image", "inspect"), {
        exitCode: 1,
        stderr: "No such image",
      });
      const adapter = makeAdapter(stub, {
        customImages: presetDeclarations(),
        stateDirectory: dir,
      });
      await expect(adapter.install?.({ modelId: "unlimited-ocr" })).resolves.toEqual({
        status: "installed",
      });
      expect((await adapter.list()).map((model) => model.modelId)).toContain("unlimited-ocr");

      stub.reset();
      await expect(adapter.uninstall?.({ modelId: "unlimited-ocr" })).resolves.toEqual({
        status: "uninstalled",
      });
      expect(stub.calls.map((call) => call.args)).toEqual([
        ["stop", "radium-custom-unlimited-ocr"],
        ["rm", "radium-custom-unlimited-ocr"],
        ["image", "rm", "vllm/vllm-openai:unlimited-ocr"],
      ]);
      await expect(stat(entry)).rejects.toThrow();
      await expect(stat(lock)).rejects.toThrow();
      await expect(
        stat(join(dir, "hf-cache", "hub", "models--other--thing")),
      ).resolves.toBeDefined();

      stub.on(stubDockerArgsInclude("image", "inspect"), {
        exitCode: 1,
        stderr: "No such image",
      });
      expect((await adapter.list()).map((model) => model.modelId)).not.toContain("unlimited-ocr");
    });
  });

  test("an already-absent image counts as deleted, and engine-wide uninstall stays refused", async () => {
    const stub = createStubDocker();
    stub.on(stubDockerArgsInclude("image", "rm"), {
      exitCode: 1,
      stderr: "Error response from daemon: No such image: vllm/vllm-openai:unlimited-ocr",
    });
    const adapter = makeAdapter(stub, { customImages: presetDeclarations() });
    await expect(adapter.uninstall?.({})).rejects.toThrow("LOCAL_AI_UNSUPPORTED");
    await expect(adapter.uninstall?.({ modelId: "unlimited-ocr" })).resolves.toEqual({
      status: "uninstalled",
    });
    expect(stub.calls.map((call) => call.args)).toContainEqual([
      "image",
      "rm",
      "vllm/vllm-openai:unlimited-ocr",
    ]);
  });

  test("weights stay while another declaration serves the same reference", async () => {
    await withStateDir(async (dir) => {
      const { entry } = await writePresetWeights(dir);
      const stub = createStubDocker();
      const copy = { ...UNLIMITED_OCR_PRESET, id: "ocr-copy", image: "example/copy:1" };
      const adapter = makeAdapter(stub, {
        customImages: [...presetDeclarations(), copy],
        stateDirectory: dir,
      });
      await expect(adapter.uninstall?.({ modelId: "unlimited-ocr" })).resolves.toEqual({
        status: "uninstalled",
      });
      await expect(stat(entry)).resolves.toBeDefined();
    });
  });

  test("an operator override under the preset id keeps the preset weights and removes its own image", async () => {
    await withStateDir(async (dir) => {
      const { entry } = await writePresetWeights(dir);
      const stub = createStubDocker();
      const adapter = makeAdapter(stub, {
        customImages: [{ ...UNLIMITED_OCR_PRESET, image: "example/custom-ocr:1" }],
        stateDirectory: dir,
      });
      await expect(adapter.uninstall?.({ modelId: "unlimited-ocr" })).resolves.toEqual({
        status: "uninstalled",
      });
      expect(stub.calls.map((call) => call.args)).toContainEqual([
        "image",
        "rm",
        "example/custom-ocr:1",
      ]);
      await expect(stat(entry)).resolves.toBeDefined();
    });
  });

  test("an image-removal failure reports the fixed code and leaves the preset listed", async () => {
    const stub = createStubDocker();
    stub.on(stubDockerArgsInclude("image", "rm"), {
      exitCode: 1,
      stderr: "conflict: unable to remove repository reference (image is being used)",
    });
    const adapter = makeAdapter(stub, { customImages: presetDeclarations() });
    await expect(adapter.uninstall?.({ modelId: "unlimited-ocr" })).rejects.toThrow(
      "LOCAL_AI_FAILED",
    );
    expect((await adapter.list()).map((model) => model.modelId)).toContain("unlimited-ocr");
  });
});

describe("preset registry wiring", () => {
  test("createEngineAdapters seeds the custom adapter with built-in presets", async () => {
    const stub = createStubDocker();
    const adapters = createEngineAdapters({ process: stub.process, which: stub.which, env: {} });
    const models = await adapters["custom-image"].list();
    expect(models.map((model) => model.modelId)).toContain("unlimited-ocr");
    const preset = models.find((model) => model.modelId === "unlimited-ocr");
    expect(preset).toMatchObject({
      name: "baidu/Unlimited-OCR (NVIDIA Only)",
      capabilities: ["ocr"],
      trainedMaxContext: 32768,
    });
    await adapters["custom-image"].close();
  });
});
