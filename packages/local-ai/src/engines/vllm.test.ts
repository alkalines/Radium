import { describe, expect, test } from "bun:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { LocalAiError } from "../errors.js";
import type { LocalAiDeps, PrivilegedRunner } from "../types.js";
import { createVllmAdapter, vllmImageForVendor } from "./vllm.js";
import { createStubDocker, stubDockerCommand, type StubDocker } from "./stub-docker.js";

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

function makeAdapter(stub: StubDocker, extra: LocalAiDeps = {}) {
  return createVllmAdapter({
    process: stub.process,
    which: stub.which,
    stateDirectory: "/tmp/radium-vllm-test",
    ...extra,
  });
}

function runCall(stub: StubDocker) {
  return stub.calls.find((call) => call.args[0] === "run");
}

describe("vllm-docker detection", () => {
  test("docker missing (which gives null) reports docker-unavailable and never throws", async () => {
    const stub = createStubDocker();
    const adapter = createVllmAdapter({
      process: stub.process,
      which: () => null,
      stateDirectory: "/tmp/radium-vllm-test",
    });
    const detection = await adapter.detect();
    expect(detection).toMatchObject({
      engine: "vllm-docker",
      available: false,
      reason: "docker-unavailable",
    });
    expect(stub.calls).toHaveLength(0);
  });

  test("docker present but socket refuses this account reports docker-permission-denied", async () => {
    const stub = createStubDocker();
    stub.on(stubDockerCommand("version"), {
      exitCode: 1,
      stderr:
        'permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock: Get "http://%2Fvar%2Frun%2Fdocker.sock/v1.47/version": dial unix /var/run/docker.sock: connect: permission denied',
    });
    const adapter = makeAdapter(stub);
    const detection = await adapter.detect();
    expect(detection).toMatchObject({
      engine: "vllm-docker",
      available: false,
      reason: "docker-permission-denied",
    });
  });

  test("docker present reports its version; capability matrix is safetensors-only", async () => {
    const stub = createStubDocker();
    const adapter = makeAdapter(stub);
    const detection = await adapter.detect();
    expect(detection).toMatchObject({ engine: "vllm-docker", available: true, version: "27.0.0" });
    expect(adapter.capabilityMatrix()).toEqual({
      engine: "vllm-docker",
      formats: ["safetensors", "safetensors-awq", "safetensors-gptq", "safetensors-fp8"],
      unloadSupport: "stop-mapped",
    });
    const root = await adapter.storeRoot();
    expect(root).toEqual({
      engine: "vllm-docker",
      root: "/tmp/radium-vllm-test/vllm-weights",
      relocatable: true,
    });
  });

  test("docker present but image not pulled and no container reports not-installed", async () => {
    const stub = createStubDocker();
    stub.on(stubDockerCommand("image"), {
      stdout: "",
      stderr: "Error response from daemon: No such image: vllm/vllm-openai:latest",
      exitCode: 1,
    });
    const adapter = makeAdapter(stub);
    expect(await adapter.detect()).toMatchObject({
      engine: "vllm-docker",
      available: false,
      reason: "not-installed",
    });
  });

  test("VLLM_WEIGHTS_DIR env overrides the weights root", async () => {
    const stub = createStubDocker();
    const adapter = makeAdapter(stub, { env: { VLLM_WEIGHTS_DIR: "/data/weights" } });
    expect((await adapter.storeRoot()).root).toBe("/data/weights");
  });
});

describe("vllm-docker install with socket permission denied", () => {
  test("a one-time password runs only Docker commands and does not grant ongoing access", async () => {
    const stub = createStubDocker();
    stub.on(stubDockerCommand("version"), {
      exitCode: 1,
      stderr:
        'permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock: Get "http://%2Fvar%2Frun%2Fdocker.sock/v1.47/version": dial unix /var/run/docker.sock: connect: permission denied',
    });
    const privilegedCalls: string[][] = [];
    const runPrivileged: PrivilegedRunner = async (file, args) => {
      privilegedCalls.push([file, ...args]);
      return { stdout: "", stderr: "", exitCode: 0 };
    };
    const adapter = createVllmAdapter({
      process: stub.process,
      which: (name) => name,
      stateDirectory: "/tmp/radium-vllm-test",
      env: { USER: "worker" },
    });
    await expect(adapter.install?.({ runPrivileged })).resolves.toEqual({ status: "installed" });
    expect(privilegedCalls).toEqual([
      ["docker", "version"],
      ["docker", "pull", "vllm/vllm-openai:latest"],
    ]);
    // The unprivileged pull path never ran: this account still cannot reach the daemon.
    expect(stub.calls.some((call) => call.args[0] === "pull")).toBe(false);
    await expect(adapter.detect()).resolves.toMatchObject({
      available: false,
      reason: "docker-permission-denied",
    });
  });

  test("without a password it reports the sudo outcome", async () => {
    const stub = createStubDocker();
    stub.on(stubDockerCommand("version"), {
      exitCode: 1,
      stderr:
        'permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock: Get "http://%2Fvar%2Frun%2Fdocker.sock/v1.47/version": dial unix /var/run/docker.sock: connect: permission denied',
    });
    const adapter = makeAdapter(stub);
    await expect(adapter.install?.({})).rejects.toThrow("LOCAL_AI_SUDO_REQUIRED");
  });

  test("a rejected password reports the sudo outcome without attempting a pull", async () => {
    const stub = createStubDocker();
    stub.on(stubDockerCommand("version"), {
      exitCode: 1,
      stderr: "permission denied while trying to connect to the Docker daemon socket",
    });
    const privilegedCalls: string[][] = [];
    const runPrivileged: PrivilegedRunner = async (file, args) => {
      privilegedCalls.push([file, ...args]);
      return { stdout: "", stderr: "Sorry, try again.", exitCode: 1 };
    };
    const adapter = makeAdapter(stub);
    await expect(adapter.install?.({ runPrivileged })).rejects.toThrow("LOCAL_AI_SUDO_REQUIRED");
    expect(privilegedCalls).toEqual([["docker", "version"]]);
  });
});

describe("vllm-docker vendor images", () => {
  test("each detected vendor resolves its official upstream image; unknown keeps CUDA", () => {
    expect(vllmImageForVendor("nvidia")).toBe("vllm/vllm-openai:latest");
    expect(vllmImageForVendor("amd")).toBe("vllm/vllm-openai-rocm:latest");
    expect(vllmImageForVendor("intel")).toBe("vllm/vllm-openai-xpu:latest");
    expect(vllmImageForVendor("ascend")).toBe("quay.io/ascend/vllm-ascend:latest");
    expect(vllmImageForVendor("unknown")).toBe("vllm/vllm-openai:latest");
  });

  test("an AMD host launches the ROCm image with ROCm passthrough, a profile image wins", async () => {
    const server = await startStubServer(() => 200);
    try {
      const stub = createStubDocker();
      const adapter = makeAdapter(stub, {
        hardware: async () => ({
          devices: [{ index: 0, vendor: "AMD", name: "Radeon RX 7900 XTX", vramTotalBytes: 1024 }],
        }),
      });
      await adapter.start("org/model", {
        profile: { engine: "vllm-docker", bindPort: server.port, gpuFlags: ["--gpus=all"] },
      });
      const run = runCall(stub);
      expect(run?.args).toContain("vllm/vllm-openai-rocm:latest");
      expect(run?.args).not.toContain("vllm/vllm-openai:latest");
      expect(run?.args).toContain("--device=/dev/kfd");
      expect(run?.args).not.toContain("--gpus=all");

      stub.reset();
      await adapter.start("org/model", {
        profile: {
          engine: "vllm-docker",
          bindPort: server.port,
          image: "example/my-vllm:1",
          gpuFlags: ["--gpus=all"],
        },
      });
      expect(runCall(stub)?.args).toContain("example/my-vllm:1");
      expect(runCall(stub)?.args).not.toContain("vllm/vllm-openai-rocm:latest");
    } finally {
      await server.close();
    }
  });

  test("an Intel host launches the XPU image; an Ascend host the vLLM-Ascend image and runtime env", async () => {
    const server = await startStubServer(() => 200);
    try {
      const intelStub = createStubDocker();
      const intel = makeAdapter(intelStub, {
        hardware: async () => ({
          devices: [{ index: 0, name: "Intel Arc A770", vramTotalBytes: 1024 }],
        }),
      });
      await intel.start("org/model", {
        profile: { engine: "vllm-docker", bindPort: server.port, gpuFlags: ["--gpus=all"] },
      });
      expect(runCall(intelStub)?.args).toContain("vllm/vllm-openai-xpu:latest");
      expect(runCall(intelStub)?.args).toContain("--device=/dev/dri");
      expect(runCall(intelStub)?.args).not.toContain("--device=/dev/kfd");

      const ascendStub = createStubDocker();
      const ascend = makeAdapter(ascendStub, {
        hardware: async () => ({
          devices: [{ index: 0, vendor: "Huawei", name: "Ascend910B3", vramTotalBytes: 1024 }],
        }),
      });
      await ascend.start("org/model", {
        profile: { engine: "vllm-docker", bindPort: server.port, gpuFlags: ["--gpus=all"] },
      });
      expect(runCall(ascendStub)?.args).toContain("quay.io/ascend/vllm-ascend:latest");
      expect(runCall(ascendStub)?.args).toContain("ASCEND_VISIBLE_DEVICES=all");
      expect(runCall(ascendStub)?.args).not.toContain("--gpus=all");
    } finally {
      await server.close();
    }
  });

  test("pull on an AMD host pulls the ROCm image; detection follows the resolved image", async () => {
    const stub = createStubDocker();
    stub.on(stubDockerCommand("image"), (call) =>
      call.args.includes("vllm/vllm-openai-rocm:latest")
        ? { stdout: "[{}]" }
        : { exitCode: 1, stderr: "Error response from daemon: No such image" },
    );
    const adapter = makeAdapter(stub, {
      hardware: async () => ({
        devices: [{ index: 0, vendor: "AMD", vramTotalBytes: 1024 }],
      }),
    });
    // Only the ROCm image is present: detection reads available on this AMD host, where the
    // old fixed CUDA presence check would have reported not-installed.
    expect(await adapter.detect()).toMatchObject({ engine: "vllm-docker", available: true });
    await adapter.pull({ reference: "org/model" });
    const pull = stub.calls.find((call) => call.args[0] === "pull");
    expect(pull?.args).toEqual(["pull", "vllm/vllm-openai-rocm:latest"]);
  });
});

describe("vllm-docker start", () => {
  test("builds the run argv from the profile and polls /health", async () => {
    const server = await startStubServer(() => 200);
    try {
      const stub = createStubDocker();
      const adapter = makeAdapter(stub);
      const info = await adapter.start("Qwen/Qwen2.5-7B-Instruct", {
        profile: {
          engine: "vllm-docker",
          bindPort: server.port,
          contextLength: 8192,
          kvCacheDtype: "fp8",
          maxNumSeqs: 4,
          gpuFlags: ["--gpus=all"],
        },
      });
      expect(runCall(stub)?.file).toBe("docker");
      expect(runCall(stub)?.args).toEqual([
        "run",
        "-d",
        "--name",
        "radium-vllm-qwen-qwen2-5-7b-instruct",
        "-p",
        `127.0.0.1:${server.port}:8000`,
        "--gpus=all",
        "vllm/vllm-openai:latest",
        "--model",
        "Qwen/Qwen2.5-7B-Instruct",
        "--served-model-name",
        "Qwen/Qwen2.5-7B-Instruct",
        "--max-model-len",
        "8192",
        "--kv-cache-dtype",
        "fp8",
        "--max-num-seqs",
        "4",
      ]);
      expect(server.requests).toContain("/health");
      expect(info).toMatchObject({
        engine: "vllm-docker",
        modelId: "Qwen/Qwen2.5-7B-Instruct",
        state: "loaded",
        capabilities: ["chat"],
        capabilitiesKnown: true,
        contextLength: 8192,
      });
      expect(info?.endpoint).toEqual({
        url: `http://127.0.0.1:${server.port}/v1`,
        kind: "openai-compatible",
        upstreamModelId: "Qwen/Qwen2.5-7B-Instruct",
        contextLength: 8192,
      });
    } finally {
      await server.close();
    }
  });

  test("falls back to /v1/models when /health does not answer", async () => {
    const server = await startStubServer((path) => (path === "/v1/models" ? 200 : 503));
    try {
      const stub = createStubDocker();
      const adapter = makeAdapter(stub);
      const info = await adapter.start("org/model", {
        profile: { engine: "vllm-docker", bindPort: server.port },
      });
      expect(info?.state).toBe("loaded");
      expect(server.requests).toContain("/health");
      expect(server.requests).toContain("/v1/models");
    } finally {
      await server.close();
    }
  });

  test("profile image wins over the default, device all adds --gpus=all, default port is 8000", async () => {
    const server = await startStubServer(() => 200);
    try {
      const stub = createStubDocker();
      const adapter = makeAdapter(stub, { endpoints: { "vllm-docker": server.url } });
      await adapter.start("org/model", {
        profile: { engine: "vllm-docker", image: "custom/vllm:rocm", device: "all" },
      });
      const args = runCall(stub)?.args ?? [];
      expect(args).toContain("custom/vllm:rocm");
      expect(args).toContain("--gpus=all");
      // No bindPort: the publish port follows the endpoints-override port (the stub's).
      expect(args).toContain(`127.0.0.1:${server.port}:8000`);
    } finally {
      await server.close();
    }
  });

  test("tensor parallel and memory utilization append their flags and expose all GPUs", async () => {
    const server = await startStubServer(() => 200);
    try {
      const stub = createStubDocker();
      const adapter = makeAdapter(stub);
      await adapter.start("org/model", {
        profile: {
          engine: "vllm-docker",
          bindPort: server.port,
          tensorParallelSize: 2,
          gpuMemoryUtilization: 0.85,
        },
      });
      const args = runCall(stub)?.args ?? [];
      expect(args).toContain("--gpus=all");
      expect(args[args.indexOf("--tensor-parallel-size") + 1]).toBe("2");
      expect(args[args.indexOf("--gpu-memory-utilization") + 1]).toBe("0.85");
      expect(args).not.toContain("--pipeline-parallel-size");
    } finally {
      await server.close();
    }
  });

  test("pipeline parallel appends its flag; unset distribution adds neither", async () => {
    const server = await startStubServer(() => 200);
    try {
      const stub = createStubDocker();
      const adapter = makeAdapter(stub);
      await adapter.start("org/model", {
        profile: { engine: "vllm-docker", bindPort: server.port, pipelineParallelSize: 4 },
      });
      const piped = runCall(stub)?.args ?? [];
      expect(piped).toContain("--gpus=all");
      expect(piped[piped.indexOf("--pipeline-parallel-size") + 1]).toBe("4");
      expect(piped).not.toContain("--tensor-parallel-size");

      const plainStub = createStubDocker();
      const plain = makeAdapter(plainStub);
      await plain.start("org/model", {
        profile: { engine: "vllm-docker", bindPort: server.port },
      });
      const plainArgs = runCall(plainStub)?.args ?? [];
      expect(plainArgs).not.toContain("--tensor-parallel-size");
      expect(plainArgs).not.toContain("--pipeline-parallel-size");
      expect(plainArgs).not.toContain("--gpu-memory-utilization");
    } finally {
      await server.close();
    }
  });

  test("no GPU flag by default, and a storeRoot mounts at /models with a path-like model arg", async () => {
    const server = await startStubServer(() => 200);
    try {
      const stub = createStubDocker();
      const adapter = makeAdapter(stub);
      await adapter.start("org/model", {
        profile: { engine: "vllm-docker", bindPort: server.port, storeRoot: "/tmp/weights-store" },
      });
      const args = runCall(stub)?.args ?? [];
      expect(args.some((arg) => arg.startsWith("--gpus"))).toBe(false);
      const mountIndex = args.indexOf("/tmp/weights-store:/models:ro");
      expect(mountIndex).toBeGreaterThan(-1);
      expect(args[mountIndex - 1]).toBe("-v");
      expect(args[args.indexOf("--model") + 1]).toBe("/models/org/model");
    } finally {
      await server.close();
    }
  });

  test("uninstall removes only the runtime image", async () => {
    const stub = createStubDocker();
    const adapter = makeAdapter(stub);
    if (!adapter.uninstall) throw new Error("vLLM adapter must support uninstall");
    const uninstall = adapter.uninstall;
    const result = await uninstall({ image: "custom/vllm:rocm" });
    expect(result).toEqual({ status: "uninstalled" });
    expect(stub.calls.map((call) => call.args)).toContainEqual(["image", "rm", "custom/vllm:rocm"]);
    const fallbackStub = createStubDocker();
    const fallback = makeAdapter(fallbackStub);
    if (!fallback.uninstall) throw new Error("vLLM adapter must support uninstall");
    await fallback.uninstall({});
    expect(fallbackStub.calls.map((call) => call.args)).toContainEqual([
      "image",
      "rm",
      "vllm/vllm-openai:latest",
    ]);
  });

  test("unhealthy start fails with the fixed code (clock-jumped deadline keeps it fast)", async () => {
    const server = await startStubServer(() => 503);
    try {
      const stub = createStubDocker();
      let tick = 0;
      const adapter = makeAdapter(stub, {
        now: () => {
          // Jump past the cold-start health budget in a couple of polls, not real minutes.
          tick += 300_000;
          return tick;
        },
      });
      const failure = await adapter
        .start("org/model", {
          profile: { engine: "vllm-docker", bindPort: server.port },
        })
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(LocalAiError);
      const localAiFailure = failure as LocalAiError;
      expect(localAiFailure.code).toBe("LOCAL_AI_FAILED");
      // The stub container printed no logs: the excerpt still explains the failure honestly
      // instead of reading as "no engine output was captured".
      expect(localAiFailure.detail?.join("\n")).toContain("never became healthy");
      expect(server.requests.length).toBeGreaterThan(1);
    } finally {
      await server.close();
    }
  });

  test("health() probes the endpoint override without any docker call", async () => {
    const server = await startStubServer((path) => (path === "/v1/models" ? 200 : 503));
    try {
      const stub = createStubDocker();
      const adapter = makeAdapter(stub, { endpoints: { "vllm-docker": server.url } });
      await expect(adapter.health()).resolves.toBe(true);
      expect(stub.calls).toHaveLength(0);
    } finally {
      await server.close();
    }
  });
});

describe("vllm-docker list/pull/stop/remove", () => {
  test("list parses ps lines into loaded/stopped models with loopback endpoints", async () => {
    const stub = createStubDocker();
    stub.on(stubDockerCommand("ps"), {
      stdout:
        "radium-vllm-org-model Up 2 minutes\nradium-vllm-other Exited (0) 3 minutes ago\n\nunrelated Up 1 minute\n",
    });
    const adapter = makeAdapter(stub);
    const models = await adapter.list();
    expect(models).toHaveLength(2);
    expect(models[0]).toMatchObject({
      engine: "vllm-docker",
      modelId: "org-model",
      state: "loaded",
      capabilities: ["chat"],
      capabilitiesKnown: true,
    });
    expect(models[0]?.endpoint).toEqual({
      url: "http://127.0.0.1:8000/v1",
      kind: "openai-compatible",
      upstreamModelId: "org-model",
    });
    expect(models[1]).toMatchObject({ modelId: "other", state: "stopped" });
    expect(models[1]?.endpoint).toBeUndefined();
  });

  test("pull docker-pulls the default image and records the model unloaded", async () => {
    const stub = createStubDocker();
    const adapter = makeAdapter(stub);
    const progress: string[] = [];
    const info = await adapter.pull({
      reference: "org/model",
      contextLength: 4096,
      onProgress: (entry) => progress.push(entry.state),
    });
    expect(stub.calls[0]?.args).toEqual(["pull", "vllm/vllm-openai:latest"]);
    expect(info).toMatchObject({
      engine: "vllm-docker",
      modelId: "org/model",
      state: "unloaded",
      capabilities: ["chat"],
      capabilitiesKnown: true,
      contextLength: 4096,
    });
    expect(progress).toEqual(["running", "succeeded"]);
    // The pulled expectation is listed (unloaded) even before any container exists.
    await expect(adapter.inspect("org/model")).resolves.toMatchObject({ state: "unloaded" });
  });

  test("stop and remove issue docker stop/rm for the deterministic container name", async () => {
    const stub = createStubDocker();
    const adapter = makeAdapter(stub);
    await adapter.pull({ reference: "org/model" });
    stub.reset();
    const stopped = await adapter.stop("org/model");
    expect(stopped?.state).toBe("stopped");
    await adapter.remove("org/model");
    expect(stub.calls.map((call) => call.args)).toEqual([
      ["stop", "radium-vllm-org-model"],
      ["stop", "radium-vllm-org-model"],
      ["rm", "radium-vllm-org-model"],
    ]);
    // Pull state is forgotten with the container.
    await expect(adapter.inspect("org/model")).resolves.toBeNull();
  });

  test("load maps to start and unload maps to stop (stop-mapped)", async () => {
    const server = await startStubServer(() => 200);
    try {
      const stub = createStubDocker();
      const adapter = makeAdapter(stub);
      const loaded = await adapter.load("org/model", {
        profile: { engine: "vllm-docker", bindPort: server.port },
      });
      expect(loaded.state).toBe("loaded");
      const unloaded = await adapter.unload("org/model");
      expect(unloaded.state).toBe("stopped");
      expect(stub.calls.map((call) => call.args[0])).toEqual(["run", "stop"]);
    } finally {
      await server.close();
    }
  });
});

describe("vllm-docker importLocal", () => {
  test("records the source dir without copying, and start bind-mounts it read-only", async () => {
    const server = await startStubServer(() => 200);
    try {
      const stub = createStubDocker();
      const adapter = makeAdapter(stub);
      const imported = await adapter.importLocal?.({
        sourceDir: "/data/models/org-model",
        digest: "a".repeat(64),
      });
      expect(imported).toMatchObject({
        engine: "vllm-docker",
        modelId: "org-model",
        state: "unloaded",
        storePath: "/data/models/org-model",
        digest: "a".repeat(64),
      });
      expect(stub.calls).toHaveLength(0);
      await adapter.start("org-model", {
        profile: { engine: "vllm-docker", bindPort: server.port },
      });
      const args = runCall(stub)?.args ?? [];
      expect(args).toContain("/data/models/org-model:/weights:ro");
      expect(args[args.indexOf("--model") + 1]).toBe("/weights");
    } finally {
      await server.close();
    }
  });
});

describe("vllm serving load", () => {
  test("a loaded model reports running/waiting gauges and its configured capacity", async () => {
    const server = createServer((request, response) => {
      const path = request.url ?? "/";
      if (path === "/metrics") {
        response.statusCode = 200;
        response.end(
          [
            'vllm:num_requests_running{model_name="org/model",engine="0"} 3.0',
            'vllm:num_requests_waiting{model_name="org/model",engine="0"} 2.0',
            "# HELP vllm:num_requests_running ignored comment",
          ].join("\n"),
        );
        return;
      }
      response.statusCode = path === "/health" ? 200 : 503;
      response.end("stub");
    });
    const listening = Promise.withResolvers<void>();
    server.once("error", listening.reject);
    server.listen(0, "127.0.0.1", () => listening.resolve());
    await listening.promise;
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("stub server has no port");
    const port = (address as AddressInfo).port;
    try {
      const stub = createStubDocker();
      stub.on(stubDockerCommand("ps"), {
        stdout: "radium-vllm-org-model Up 2 minutes\n",
      });
      const adapter = makeAdapter(stub, {
        endpoints: { "vllm-docker": `http://127.0.0.1:${port}` },
      });
      await adapter.start("org/model", {
        profile: { engine: "vllm-docker", bindPort: port, maxNumSeqs: 8 },
      });
      const models = await adapter.list();
      const model = models.find((entry) => entry.modelId === "org/model");
      expect(model).toMatchObject({
        state: "loaded",
        activeRequests: 3,
        waitingRequests: 2,
        maxConcurrent: 8,
      });
    } finally {
      const closed = Promise.withResolvers<void>();
      server.close(() => closed.resolve());
      await closed.promise;
    }
  });

  test("without a metrics route the counts stay absent", async () => {
    const server = await startStubServer(() => 503);
    try {
      const stub = createStubDocker();
      stub.on(stubDockerCommand("ps"), {
        stdout: "radium-vllm-org-model Up 2 minutes\n",
      });
      const adapter = makeAdapter(stub, {
        endpoints: { "vllm-docker": server.url },
      });
      const models = await adapter.list();
      // No session-known entry: the container slug is the id (see the list suite).
      const model = models.find((entry) => entry.modelId === "org-model");
      expect(model?.state).toBe("loaded");
      expect(model?.activeRequests).toBeUndefined();
      expect(model?.waitingRequests).toBeUndefined();
    } finally {
      await server.close();
    }
  });
});
