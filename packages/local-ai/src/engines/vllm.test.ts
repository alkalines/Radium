import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

/** A fresh state directory per adapter: persisted known models must never leak between tests. */
function freshStateDirectory(): string {
  return mkdtempSync(join(tmpdir(), "radium-vllm-test-"));
}

function makeAdapter(stub: StubDocker, extra: LocalAiDeps = {}) {
  return createVllmAdapter({
    process: stub.process,
    which: stub.which,
    stateDirectory: freshStateDirectory(),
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
      stateDirectory: freshStateDirectory(),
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
    expect(root.engine).toBe("vllm-docker");
    expect(root.root?.endsWith("/vllm-weights")).toBe(true);
    expect(root.relocatable).toBe(true);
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
      stateDirectory: freshStateDirectory(),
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
        // Classic KV sizing is the Radium default (absent disableExtensibleKvCache reads on).
        "--no-enable-extensible-kv-cache",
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

  test("legacy fp16/bf16 KV dtype spellings canonicalize to the names current vLLM enumerates", async () => {
    const server = await startStubServer(() => 200);
    try {
      const stub = createStubDocker();
      const adapter = makeAdapter(stub);
      await adapter.start("org/model", {
        profile: { engine: "vllm-docker", bindPort: server.port, kvCacheDtype: "fp16" },
      });
      const args = runCall(stub)?.args ?? [];
      expect(args[args.indexOf("--kv-cache-dtype") + 1]).toBe("float16");
      expect(args).not.toContain("fp16");
    } finally {
      await server.close();
    }
  });

  test("kvCacheMemoryBytes launches the explicit size and omits utilization; unset keeps automatic sizing", async () => {
    const server = await startStubServer(() => 200);
    try {
      const stub = createStubDocker();
      const adapter = makeAdapter(stub);
      await adapter.start("org/model", {
        profile: {
          engine: "vllm-docker",
          bindPort: server.port,
          kvCacheMemoryBytes: 1_680_924_672,
          gpuMemoryUtilization: 0.85,
        },
      });
      const args = runCall(stub)?.args ?? [];
      expect(args).toContain("--kv-cache-memory-bytes=1680924672");
      expect(args).not.toContain("--gpu-memory-utilization");

      const plainStub = createStubDocker();
      const plain = makeAdapter(plainStub);
      await plain.start("org/model", {
        profile: { engine: "vllm-docker", bindPort: server.port, gpuMemoryUtilization: 0.85 },
      });
      const plainArgs = runCall(plainStub)?.args ?? [];
      expect(plainArgs).toContain("--gpu-memory-utilization");
      expect(plainArgs.some((arg) => arg.startsWith("--kv-cache-memory-bytes"))).toBe(false);
    } finally {
      await server.close();
    }
  });

  test("trustRemoteCode appends --trust-remote-code after the managed flags; unset adds nothing", async () => {
    const server = await startStubServer(() => 200);
    try {
      const stub = createStubDocker();
      const adapter = makeAdapter(stub);
      await adapter.start("org/model", {
        profile: {
          engine: "vllm-docker",
          bindPort: server.port,
          trustRemoteCode: true,
          extraArgs: ["--generation-config", "vllm"],
        },
      });
      const args = runCall(stub)?.args ?? [];
      expect(args).toContain("--trust-remote-code");
      // The dedicated choice lands with the managed flags, before raw extra arguments.
      expect(args.indexOf("--trust-remote-code")).toBeLessThan(args.indexOf("--generation-config"));
      expect(args).not.toContain("--tensor-parallel-size");

      const plainStub = createStubDocker();
      const plain = makeAdapter(plainStub);
      await plain.start("org/model", {
        profile: { engine: "vllm-docker", bindPort: server.port },
      });
      expect(runCall(plainStub)?.args ?? []).not.toContain("--trust-remote-code");
    } finally {
      await server.close();
    }
  });

  test("extensible-cache disable is the default; enforce-eager is opt-in", async () => {
    const server = await startStubServer(() => 200);
    try {
      // Absent fields (an older saved profile): classic sizing on, compiled graphs on.
      const absentStub = createStubDocker();
      await makeAdapter(absentStub).start("org/model", {
        profile: { engine: "vllm-docker", bindPort: server.port },
      });
      const absentArgs = runCall(absentStub)?.args ?? [];
      expect(absentArgs).toContain("--no-enable-extensible-kv-cache");
      expect(absentArgs).not.toContain("--enforce-eager");

      // Explicit choices: growable extensible cache kept, eager execution on — both land
      // with the managed flags, before raw extra arguments.
      const chosenStub = createStubDocker();
      await makeAdapter(chosenStub).start("org/model", {
        profile: {
          engine: "vllm-docker",
          bindPort: server.port,
          disableExtensibleKvCache: false,
          enforceEager: true,
          extraArgs: ["--generation-config", "vllm"],
        },
      });
      const chosenArgs = runCall(chosenStub)?.args ?? [];
      expect(chosenArgs).not.toContain("--no-enable-extensible-kv-cache");
      expect(chosenArgs).toContain("--enforce-eager");
      expect(chosenArgs.indexOf("--enforce-eager")).toBeLessThan(
        chosenArgs.indexOf("--generation-config"),
      );

      // Explicit false eager adds nothing, like unset.
      const plainStub = createStubDocker();
      await makeAdapter(plainStub).start("org/model", {
        profile: {
          engine: "vllm-docker",
          bindPort: server.port,
          disableExtensibleKvCache: true,
          enforceEager: false,
        },
      });
      const plainArgs = runCall(plainStub)?.args ?? [];
      expect(plainArgs).toContain("--no-enable-extensible-kv-cache");
      expect(plainArgs).not.toContain("--enforce-eager");
    } finally {
      await server.close();
    }
  });

  test("reasoningParser appends --reasoning-parser before extra args; unset adds nothing", async () => {
    const server = await startStubServer(() => 200);
    try {
      const stub = createStubDocker();
      await makeAdapter(stub).start("org/model", {
        profile: {
          engine: "vllm-docker",
          bindPort: server.port,
          reasoningParser: "deepseek_r1",
          extraArgs: ["--generation-config", "vllm"],
        },
      });
      const args = runCall(stub)?.args ?? [];
      expect(args[args.indexOf("--reasoning-parser") + 1]).toBe("deepseek_r1");
      // The dedicated choice lands with the managed flags, before raw extra arguments.
      expect(args.indexOf("--reasoning-parser")).toBeLessThan(args.indexOf("--generation-config"));

      const plainStub = createStubDocker();
      await makeAdapter(plainStub).start("org/model", {
        profile: { engine: "vllm-docker", bindPort: server.port },
      });
      expect(runCall(plainStub)?.args ?? []).not.toContain("--reasoning-parser");
    } finally {
      await server.close();
    }
  });

  test("toolCallParser launches auto tool choice with its parser; unset adds neither", async () => {
    const server = await startStubServer(() => 200);
    try {
      const stub = createStubDocker();
      await makeAdapter(stub).start("org/model", {
        profile: {
          engine: "vllm-docker",
          bindPort: server.port,
          toolCallParser: "nanbeige",
          extraArgs: ["--generation-config", "vllm"],
        },
      });
      const args = runCall(stub)?.args ?? [];
      expect(args).toContain("--enable-auto-tool-choice");
      expect(args[args.indexOf("--tool-call-parser") + 1]).toBe("nanbeige");
      // Both launch flags land with the managed flags, before raw extra arguments.
      expect(args.indexOf("--enable-auto-tool-choice")).toBeLessThan(
        args.indexOf("--generation-config"),
      );

      const plainStub = createStubDocker();
      await makeAdapter(plainStub).start("org/model", {
        profile: { engine: "vllm-docker", bindPort: server.port },
      });
      const plainArgs = runCall(plainStub)?.args ?? [];
      expect(plainArgs).not.toContain("--enable-auto-tool-choice");
      expect(plainArgs).not.toContain("--tool-call-parser");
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

  test("a plain launch requests all GPUs by default, and a storeRoot mounts at /models with a path-like model arg", async () => {
    const server = await startStubServer(() => 200);
    try {
      const stub = createStubDocker();
      const adapter = makeAdapter(stub);
      await adapter.start("org/model", {
        profile: { engine: "vllm-docker", bindPort: server.port, storeRoot: "/tmp/weights-store" },
      });
      const args = runCall(stub)?.args ?? [];
      // No GPU request would start the container device-less and vLLM would die inside it
      // ("failed to infer device type"); a plain profile therefore always asks for the GPU.
      expect(args).toContain("--gpus=all");
      const mountIndex = args.indexOf("/tmp/weights-store:/models:ro");
      expect(mountIndex).toBeGreaterThan(-1);
      expect(args[mountIndex - 1]).toBe("-v");
      expect(args[args.indexOf("--model") + 1]).toBe("/models/org/model");

      // An explicit cpu device is the one no-GPU opt-out (a CPU image named by the owner).
      const cpuStub = createStubDocker();
      const cpuAdapter = makeAdapter(cpuStub);
      await cpuAdapter.start("org/model", {
        profile: { engine: "vllm-docker", bindPort: server.port, device: "cpu" },
      });
      const cpuArgs = runCall(cpuStub)?.args ?? [];
      expect(cpuArgs.some((arg) => arg.startsWith("--gpus"))).toBe(false);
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

  test("an unhealthy start carries the container's stderr traceback, not the silent-death fallback", async () => {
    const server = await startStubServer(() => 503);
    try {
      const stub = createStubDocker();
      stub.on(stubDockerCommand("inspect"), { stdout: "exited\n" });
      // Python engines print tracebacks to stderr; stdout stays empty.
      stub.on(stubDockerCommand("logs"), {
        stderr:
          "RuntimeError: Failed to infer device type, please set the environment variable `VLLM_LOGGING_LEVEL=DEBUG` to turn on verbose logging to help debug the issue.\n",
      });
      const adapter = makeAdapter(stub);
      const failure = await adapter
        .start("org/model", {
          profile: { engine: "vllm-docker", bindPort: server.port },
        })
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(LocalAiError);
      const localAiFailure = failure as LocalAiError;
      expect(localAiFailure.code).toBe("LOCAL_AI_FAILED");
      expect(localAiFailure.detail?.join("\n")).toContain("Failed to infer device type");
      expect(localAiFailure.detail?.join("\n")).not.toContain("never became healthy");
    } finally {
      await server.close();
    }
  });

  test("tailLog reads the container's stderr as well as stdout", async () => {
    const stub = createStubDocker();
    stub.on(stubDockerCommand("ps"), { stdout: "radium-vllm-org-model Up 2 minutes\n" });
    stub.on(stubDockerCommand("logs"), {
      stdout: "INFO startup complete\n",
      stderr: "RuntimeError: Failed to infer device type\n",
    });
    const adapter = makeAdapter(stub);
    expect(await adapter.tailLog()).toEqual([
      "INFO startup complete",
      "RuntimeError: Failed to infer device type",
    ]);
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
      // Start reads the container log once after health to measure the loaded weights size.
      expect(stub.calls.map((call) => call.args[0])).toEqual(["run", "logs", "stop"]);
    } finally {
      await server.close();
    }
  });
});

describe("vllm-docker importLocal", () => {
  test("records the source dir without copying, and start bind-mounts it read-only", async () => {
    const server = await startStubServer(() => 200);
    const sourceDir = await mkdirTempWeightsDir();
    try {
      const stub = createStubDocker();
      const adapter = makeAdapter(stub);
      const imported = await adapter.importLocal?.({
        sourceDir,
        digest: "a".repeat(64),
      });
      expect(imported).toMatchObject({
        engine: "vllm-docker",
        modelId: "org-model",
        state: "unloaded",
        storePath: sourceDir,
        digest: "a".repeat(64),
      });
      expect(stub.calls).toHaveLength(0);
      await adapter.start("org-model", {
        profile: { engine: "vllm-docker", bindPort: server.port },
      });
      const args = runCall(stub)?.args ?? [];
      expect(args).toContain(`${sourceDir}:/weights:ro`);
      expect(args[args.indexOf("--model") + 1]).toBe("/weights");
    } finally {
      await server.close();
      await rm(sourceDir, { recursive: true, force: true });
    }
  });

  test("an imported model loads by container slug after a restart, from its recorded directory", async () => {
    const server = await startStubServer(() => 200);
    const sourceDir = await mkdirTempWeightsDir();
    const stateDirectory = freshStateDirectory();
    try {
      const firstStub = createStubDocker();
      const first = makeAdapter(firstStub, { stateDirectory });
      await first.importLocal?.({
        sourceDir,
        digest: "b".repeat(64),
        modelId: "huggingface.co/org/model:latest",
      });

      // A fresh adapter over the same state directory is the restarted Worker: the instance
      // is addressed by its container slug, and the recorded directory must still serve.
      const stub = createStubDocker();
      const adapter = makeAdapter(stub, { stateDirectory });
      await adapter.start("huggingface-co-org-model-latest", {
        profile: { engine: "vllm-docker", bindPort: server.port },
      });
      const args = runCall(stub)?.args ?? [];
      expect(args).toContain(`${sourceDir}:/weights:ro`);
      expect(args[args.indexOf("--model") + 1]).toBe("/weights");
    } finally {
      await server.close();
      await rm(sourceDir, { recursive: true, force: true });
    }
  });

  test("a recorded weights directory that vanished falls back to the hub repository", async () => {
    const server = await startStubServer(() => 200);
    const sourceDir = await mkdirTempWeightsDir();
    try {
      const stub = createStubDocker();
      const adapter = makeAdapter(stub);
      await adapter.importLocal?.({
        sourceDir,
        digest: "c".repeat(64),
        modelId: "org/model",
      });
      await rm(sourceDir, { recursive: true, force: true });
      await adapter.start("org/model", {
        profile: { engine: "vllm-docker", bindPort: server.port },
      });
      const args = runCall(stub)?.args ?? [];
      expect(args.some((arg) => arg.endsWith(":/weights:ro"))).toBe(false);
      expect(args[args.indexOf("--model") + 1]).toBe("org/model");
    } finally {
      await server.close();
    }
  });

  test("a hub-slug id with no recorded entry refuses before launching, naming the remedy", async () => {
    const stub = createStubDocker();
    const adapter = makeAdapter(stub);
    const failure = await adapter
      .start("huggingface-co-org-model-latest", {
        profile: { engine: "vllm-docker" },
      })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(LocalAiError);
    const localAiFailure = failure as LocalAiError;
    expect(localAiFailure.code).toBe("LOCAL_AI_FAILED");
    expect(localAiFailure.detail?.join("\n")).toContain("remove this vLLM (Docker) instance");
    expect(stub.calls.some((call) => call.args[0] === "run")).toBe(false);
  });

  test("a healthy start records the loader-measured weights size and reports it after a restart", async () => {
    const server = await startStubServer(() => 200);
    const stateDirectory = freshStateDirectory();
    try {
      const stub = createStubDocker();
      stub.on(stubDockerCommand("logs"), {
        stdout:
          "(EngineCore pid=225) INFO [model_runner.py:461] Model loading took 13.35 GiB memory and 216.2 seconds\n",
      });
      const adapter = makeAdapter(stub, { stateDirectory });
      const info = await adapter.start("org/model", {
        profile: { engine: "vllm-docker", bindPort: server.port },
      });
      const expectedBytes = Math.round(13.35 * 1024 ** 3);
      expect(info?.sizeBytes).toBe(expectedBytes);

      // Restarted session over the same state directory: the measured size persists and
      // is reported for the container-derived instance, so later fits use it.
      const restartedStub = createStubDocker();
      restartedStub.on(stubDockerCommand("ps"), {
        stdout: "radium-vllm-org-model Up 2 minutes\n",
      });
      const restarted = makeAdapter(restartedStub, { stateDirectory });
      await expect(restarted.inspect("org/model")).resolves.toMatchObject({
        state: "loaded",
        sizeBytes: expectedBytes,
      });
    } finally {
      await server.close();
    }
  });

  test("measurement searches the full log and prefers the profiling usage line over the loader line", async () => {
    const server = await startStubServer(() => 200);
    try {
      const stub = createStubDocker();
      const filler = Array.from({ length: 500 }, (_, index) => `INFO boot line ${index}`);
      stub.on(stubDockerCommand("logs"), {
        stdout: [
          "(EngineCore pid=225) INFO [model_runner.py:461] Model loading took 13.35 GiB memory and 216.2 seconds",
          ...filler,
          "(EngineCore pid=225) INFO [gpu_worker.py:1237] Actual usage is 13.53 GiB for consumed memory (weights + non-torch), 0.18 GiB for peak activation, and 0.0 GiB for CUDAGraph memory.",
        ].join("\n"),
      });
      const adapter = makeAdapter(stub);
      const info = await adapter.start("org/model", {
        profile: { engine: "vllm-docker", bindPort: server.port },
      });
      expect(info?.sizeBytes).toBe(Math.round(13.35 * 1024 ** 3));
      expect(info?.measuredFootprintBytes).toBe(Math.round(13.71 * 1024 ** 3));
    } finally {
      await server.close();
    }
  });

  test("a failed start still records the measured size its log printed before dying", async () => {
    const server = await startStubServer(() => 503);
    try {
      const stub = createStubDocker();
      stub.on(stubDockerCommand("inspect"), { stdout: "exited\n" });
      // The loader line prints before profiling/KV allocation, so a load that dies on a
      // budget below its real size still carries both measurements in its log — here in the
      // older four-term usage wording other builds print.
      stub.on(stubDockerCommand("logs"), {
        stdout: [
          "(EngineCore pid=225) INFO [model_runner.py:461] Model loading took 13.35 GiB memory and 216.2 seconds",
          "(EngineCore pid=225) INFO [gpu_worker.py:641] Actual usage is 13.53 GiB for weight, 0.18 GiB for peak activation, 0.0 GiB for non-torch memory, and 0.0 GiB for CUDAGraph memory.",
        ].join("\n"),
        stderr:
          "ValueError: To serve at least one request with the model's max seq len (1024), (0.04 GiB KV cache is needed, which is larger than the available KV cache memory (-3.74 GiB).\n",
      });
      const adapter = makeAdapter(stub);
      const failure = await adapter
        .start("org/model", {
          profile: { engine: "vllm-docker", bindPort: server.port },
        })
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(LocalAiError);
      expect((failure as LocalAiError).code).toBe("LOCAL_AI_FAILED");
      // The failure is unchanged, but later fits now size from the measured footprint the
      // failed load itself revealed instead of the download size.
      const info = await adapter.inspect("org/model");
      expect(info?.sizeBytes).toBe(Math.round(13.35 * 1024 ** 3));
      expect(info?.measuredFootprintBytes).toBe(Math.round(13.71 * 1024 ** 3));
    } finally {
      await server.close();
    }
  });

  test("a start whose logs carry no measured line reports no size, as before", async () => {
    const server = await startStubServer(() => 200);
    try {
      const stub = createStubDocker();
      const adapter = makeAdapter(stub);
      const info = await adapter.start("org/model", {
        profile: { engine: "vllm-docker", bindPort: server.port },
      });
      expect(info?.sizeBytes).toBeUndefined();
    } finally {
      await server.close();
    }
  });

  test("a DMR tag-form reference launches with the bare hub repository as --model", async () => {
    const server = await startStubServer(() => 200);
    try {
      const stub = createStubDocker();
      const adapter = makeAdapter(stub);
      await adapter.start("huggingface.co/org/model:latest", {
        profile: { engine: "vllm-docker", bindPort: server.port },
      });
      const args = runCall(stub)?.args ?? [];
      expect(args[args.indexOf("--model") + 1]).toBe("org/model");
    } finally {
      await server.close();
    }
  });
});

/** A real temporary weights directory (start checks recorded directories still exist). */
async function mkdirTempWeightsDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "radium-vllm-weights-"));
  const dir = join(root, "org-model");
  await mkdir(dir, { recursive: true });
  return dir;
}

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
