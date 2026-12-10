import { describe, expect, test } from "bun:test";

import { LocalAiError } from "../errors.js";
import {
  DOCKER_PS_FORMAT,
  boundedDockerLogLines,
  createDockerRunner,
  detectDockerGpuVendor,
  dockerContainerLogDetail,
  dockerContainerSlug,
  dockerGpuVendorOf,
  dockerStatusState,
  parseServingRequestGauges,
  pollHttpOk,
} from "./docker.js";
import { createStubDocker, stubDockerArgsInclude, stubDockerCommand } from "./stub-docker.js";

describe("stub-docker harness", () => {
  test("records file and argv for every invocation", async () => {
    const stub = createStubDocker();
    await stub.process.run("docker", ["ps", "-a", "--format", DOCKER_PS_FORMAT]);
    await stub.process.run("docker", ["stop", "radium-vllm-x"], { env: { A: "1" } });
    expect(stub.calls).toHaveLength(2);
    expect(stub.calls[0]).toEqual({
      file: "docker",
      args: ["ps", "-a", "--format", DOCKER_PS_FORMAT],
    });
    expect(stub.calls[1]?.args).toEqual(["stop", "radium-vllm-x"]);
    expect(stub.calls[1]?.env).toEqual({ A: "1" });
  });

  test("scripted responders match by command and can fall through", async () => {
    const stub = createStubDocker();
    stub.on(stubDockerCommand("ps"), () => undefined);
    stub.on(stubDockerArgsInclude("--filter", "name=radium-vllm-"), {
      stdout: "radium-vllm-a Up 2 minutes\n",
    });
    const runner = createDockerRunner({ process: stub.process, which: stub.which });
    const containers = await runner.listContainers("radium-vllm-");
    expect(containers).toEqual([{ name: "radium-vllm-a", status: "Up 2 minutes" }]);
    expect(stub.calls[0]?.args).toEqual([
      "ps",
      "-a",
      "--filter",
      "name=radium-vllm-",
      "--format",
      DOCKER_PS_FORMAT,
    ]);
  });

  test("reset clears recorded calls and scripted rules", async () => {
    const stub = createStubDocker();
    stub.on(stubDockerCommand("ps"), { stdout: "scripted\n" });
    await stub.process.run("docker", ["ps"]);
    stub.reset();
    const after = await stub.process.run("docker", ["ps"]);
    expect(stub.calls).toHaveLength(1);
    expect(after.stdout).toBe("");
  });
});

describe("docker runner", () => {
  test("parses the client version from docker version output", async () => {
    const stub = createStubDocker();
    const runner = createDockerRunner({ process: stub.process, which: stub.which });
    await expect(runner.available()).resolves.toEqual({ ok: true, version: "27.0.0" });
    expect(stub.calls[0]?.args).toEqual(["version"]);
  });

  test("a socket permission refusal reports permissionDenied; an unreachable daemon does not", async () => {
    const denied = createStubDocker();
    denied.on(stubDockerCommand("version"), {
      exitCode: 1,
      stderr:
        'permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock: Get "http://%2Fvar%2Frun%2Fdocker.sock/v1.47/version": dial unix /var/run/docker.sock: connect: permission denied',
    });
    const deniedRunner = createDockerRunner({ process: denied.process, which: denied.which });
    await expect(deniedRunner.available()).resolves.toEqual({ ok: false, permissionDenied: true });

    const down = createStubDocker();
    down.on(stubDockerCommand("version"), {
      exitCode: 1,
      stderr:
        "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
    });
    const downRunner = createDockerRunner({ process: down.process, which: down.which });
    await expect(downRunner.available()).resolves.toEqual({ ok: false });
  });

  test("a socket refusal retries through the privileged seam for availability and calls", async () => {
    const denied = createStubDocker();
    denied.on(stubDockerCommand("version"), {
      exitCode: 1,
      stderr: "permission denied while trying to connect to the Docker daemon socket",
    });
    denied.on(stubDockerCommand("ps"), {
      exitCode: 1,
      stderr: "permission denied while trying to connect to the Docker daemon socket",
    });
    const elevated: string[][] = [];
    const runner = createDockerRunner({
      process: denied.process,
      which: denied.which,
      runPrivileged: async (file, args) => {
        elevated.push([file, ...args]);
        return args[0] === "version"
          ? { stdout: "Client:\n Version: 27.0.0\n", stderr: "", exitCode: 0 }
          : { stdout: "radium-custom-ocr Up 2 minutes\n", stderr: "", exitCode: 0 };
      },
    });
    await expect(runner.available()).resolves.toEqual({ ok: true, version: "27.0.0" });
    await expect(runner.listContainers("radium-custom-")).resolves.toEqual([
      { name: "radium-custom-ocr", status: "Up 2 minutes" },
    ]);
    expect(elevated).toHaveLength(2);
    expect(elevated[0]?.[1]).toBe("version");
  });

  test("a failing privileged retry still reports the socket refusal, never plain unavailable", async () => {
    const denied = createStubDocker();
    denied.on(stubDockerCommand("version"), {
      exitCode: 1,
      stderr: "permission denied while trying to connect to the Docker daemon socket",
    });
    const runner = createDockerRunner({
      process: denied.process,
      which: denied.which,
      runPrivileged: async () => ({ stdout: "", stderr: "Sorry, try again.", exitCode: 1 }),
    });
    await expect(runner.available()).resolves.toEqual({ ok: false, permissionDenied: true });
  });

  test("which returning null makes the runner unavailable, never a shell fallback", async () => {
    const stub = createStubDocker();
    const runner = createDockerRunner({ process: stub.process, which: () => null });
    await expect(runner.available()).resolves.toEqual({ ok: false });
    await expect(runner.run(["version"])).rejects.toBeInstanceOf(LocalAiError);
    await expect(runner.run(["version"])).rejects.toThrow("LOCAL_AI_ENGINE_UNAVAILABLE");
    expect(stub.calls).toHaveLength(0);
  });

  test("setDockerAvailable(false) flips stub resolution to unavailable", async () => {
    const stub = createStubDocker();
    stub.setDockerAvailable(false);
    const runner = createDockerRunner({ process: stub.process, which: stub.which });
    await expect(runner.available()).resolves.toEqual({ ok: false });
  });

  test("pull/run/stop/rm helpers build argv-array docker calls", async () => {
    const stub = createStubDocker();
    const runner = createDockerRunner({ process: stub.process, which: stub.which });
    await runner.pullImage("vllm/vllm-openai:latest");
    await runner.runContainer(["-d", "--name", "radium-vllm-x", "img"]);
    await runner.stopContainer("radium-vllm-x");
    await runner.removeContainer("radium-vllm-x");
    expect(stub.calls.map((call) => call.args)).toEqual([
      ["pull", "vllm/vllm-openai:latest"],
      ["run", "-d", "--name", "radium-vllm-x", "img"],
      ["stop", "radium-vllm-x"],
      ["rm", "radium-vllm-x"],
    ]);
    expect(stub.calls.every((call) => call.file === "docker")).toBe(true);
  });

  test("listContainers tolerates blank lines and other prefixes", async () => {
    const stub = createStubDocker();
    stub.on(stubDockerCommand("ps"), {
      stdout:
        "\n radium-vllm-a Up 1 minute \nradium-vllm-b Exited (0) 2 minutes ago\nother Up 3 minutes\n",
    });
    const runner = createDockerRunner({ process: stub.process, which: stub.which });
    const containers = await runner.listContainers("radium-vllm-");
    expect(containers).toEqual([
      { name: "radium-vllm-a", status: "Up 1 minute" },
      { name: "radium-vllm-b", status: "Exited (0) 2 minutes ago" },
    ]);
  });

  test("a CDI discovery refusal retries through the NVIDIA runtime after removing the created container", async () => {
    const stub = createStubDocker();
    stub.on(stubDockerArgsInclude("--runtime=nvidia"), { stdout: "created-id\n" });
    stub.on(stubDockerCommand("run"), {
      exitCode: 1,
      stderr: "failed to discover GPU vendor from CDI: no known GPU vendor found",
    });
    const runner = createDockerRunner({ process: stub.process, which: stub.which });
    const result = await runner.runContainer([
      "-d",
      "--name",
      "radium-custom-unlimited-ocr",
      "--gpus",
      "all",
      "img",
    ]);
    expect(result.exitCode).toBe(0);
    const runs = stub.calls.filter((call) => call.args[0] === "run");
    expect(runs).toHaveLength(2);
    expect(runs[1]?.args).toContain("--runtime=nvidia");
    expect(runs[1]?.args).toContain("NVIDIA_VISIBLE_DEVICES=all");
    expect(runs[1]?.args).not.toContain("--gpus");
    const rmIndex = stub.calls.findIndex((call) => call.args[0] === "rm");
    expect(rmIndex).toBeGreaterThan(-1);
    expect(stub.calls[rmIndex]?.args).toContain("radium-custom-unlimited-ocr");
    expect(
      stub.calls.findIndex(
        (call) => call.args[0] === "run" && call.args.includes("--runtime=nvidia"),
      ),
    ).toBeGreaterThan(rmIndex);
  });

  test("a same-name leftover is removed and the launch retried with the same arguments", async () => {
    const stub = createStubDocker();
    let runs = 0;
    stub.on(stubDockerCommand("run"), () => {
      runs += 1;
      return runs === 1
        ? {
            exitCode: 1,
            stderr:
              'Conflict. The container name "/radium-vllm-x" is already in use by container "abc"',
          }
        : { stdout: "id\n" };
    });
    const runner = createDockerRunner({ process: stub.process, which: stub.which });
    const result = await runner.runContainer(["-d", "--name", "radium-vllm-x", "img"]);
    expect(result.exitCode).toBe(0);
    expect(runs).toBe(2);
    const rmIndex = stub.calls.findIndex((call) => call.args[0] === "rm");
    const secondRunIndex = stub.calls.findIndex(
      (call, index) => index > 0 && call.args[0] === "run",
    );
    expect(rmIndex).toBeGreaterThan(-1);
    expect(secondRunIndex).toBeGreaterThan(rmIndex);
  });

  test("detected AMD hardware substitutes ROCm passthrough for a generic --gpus request up front", async () => {
    const stub = createStubDocker();
    const runner = createDockerRunner({
      process: stub.process,
      which: stub.which,
      hardware: async () => ({
        devices: [{ index: 0, vendor: "AMD", name: "Radeon RX 7900 XTX", vramTotalBytes: 1024 }],
      }),
    });
    const result = await runner.runContainer(["-d", "--name", "x", "--gpus", "all", "img"]);
    expect(result.exitCode).toBe(0);
    const runs = stub.calls.filter((call) => call.args[0] === "run");
    expect(runs).toHaveLength(1);
    expect(runs[0]?.args).toContain("--device=/dev/kfd");
    expect(runs[0]?.args).toContain("--device=/dev/dri");
    expect(runs[0]?.args).not.toContain("--gpus");
  });

  test("detected Intel hardware substitutes DRM passthrough for a generic --gpus request up front", async () => {
    const stub = createStubDocker();
    const runner = createDockerRunner({
      process: stub.process,
      which: stub.which,
      hardware: async () => ({
        devices: [{ index: 0, name: "Intel Arc A770", vramTotalBytes: 1024 }],
      }),
    });
    const result = await runner.runContainer(["-d", "--name", "x", "--gpus=all", "img"]);
    expect(result.exitCode).toBe(0);
    const run = stub.calls.find((call) => call.args[0] === "run");
    expect(run?.args).toContain("--device=/dev/dri");
    expect(run?.args).not.toContain("--device=/dev/kfd");
    expect(run?.args).not.toContain("--gpus=all");
  });

  test("detected Ascend hardware substitutes runtime passthrough for a generic --gpus request up front", async () => {
    const stub = createStubDocker();
    const runner = createDockerRunner({
      process: stub.process,
      which: stub.which,
      hardware: async () => ({
        devices: [{ index: 0, vendor: "Huawei", name: "Ascend910B3", vramTotalBytes: 1024 }],
      }),
    });
    const result = await runner.runContainer(["-d", "--name", "x", "--gpus=all", "img"]);
    expect(result.exitCode).toBe(0);
    const run = stub.calls.find((call) => call.args[0] === "run");
    expect(run?.args).toContain("--device=/dev/davinci_manager");
    expect(run?.args).toContain("--device=/dev/devmm_svm");
    expect(run?.args).toContain("--device=/dev/hisi_hdc");
    expect(run?.args).toContain("ASCEND_VISIBLE_DEVICES=all");
    expect(run?.args).not.toContain("--gpus=all");
    expect(run?.args).not.toContain("--device=/dev/kfd");
  });

  test("vendor classification and precedence cover Ascend between discrete and integrated", async () => {
    expect(dockerGpuVendorOf({ vendor: "Huawei", name: "Ascend910B3" })).toBe("ascend");
    expect(dockerGpuVendorOf({ name: "Atlas 800T A2" })).toBe("unknown");
    expect(dockerGpuVendorOf({ name: "Intel Arc A770" })).toBe("intel");
    // An Ascend NPU outranks an integrated Intel GPU on the same host; NVIDIA still wins.
    const ascendAndIntel = await detectDockerGpuVendor({
      hardware: async () => ({
        devices: [
          { index: 0, name: "Intel Arc A770" },
          { index: 1, vendor: "Ascend", name: "910B3" },
        ],
      }),
    });
    expect(ascendAndIntel).toBe("ascend");
    const nvidiaAndAscend = await detectDockerGpuVendor({
      hardware: async () => ({
        devices: [
          { index: 0, vendor: "NVIDIA", name: "GeForce RTX 4090" },
          { index: 1, vendor: "Ascend", name: "910B3" },
        ],
      }),
    });
    expect(nvidiaAndAscend).toBe("nvidia");
  });

  test("operator-declared device flags launch verbatim and are never retried with vendor mechanics", async () => {
    const stub = createStubDocker();
    stub.on(stubDockerCommand("run"), {
      exitCode: 1,
      stderr: "failed to discover GPU vendor from CDI: no known GPU vendor found",
    });
    const runner = createDockerRunner({
      process: stub.process,
      which: stub.which,
      hardware: async () => ({
        devices: [{ index: 0, vendor: "AMD", vramTotalBytes: 1024 }],
      }),
    });
    const result = await runner.runContainer(["-d", "--name", "x", "--device=/dev/kfd", "img"]);
    expect(result.exitCode).toBe(1);
    const runs = stub.calls.filter((call) => call.args[0] === "run");
    expect(runs).toHaveLength(1);
    expect(runs[0]?.args).toEqual(["run", "-d", "--name", "x", "--device=/dev/kfd", "img"]);
  });

  test("a missing host group retries without --group-add, device passthrough kept", async () => {
    const stub = createStubDocker();
    let runs = 0;
    stub.on(stubDockerCommand("run"), () => {
      runs += 1;
      return runs === 1
        ? {
            exitCode: 1,
            stderr: "unable to find group render: no matching entries in group file",
          }
        : { stdout: "id\n" };
    });
    const runner = createDockerRunner({
      process: stub.process,
      which: stub.which,
      hardware: async () => ({
        devices: [{ index: 0, vendor: "AMD", vramTotalBytes: 1024 }],
      }),
    });
    const result = await runner.runContainer(["-d", "--name", "x", "--gpus", "all", "img"]);
    expect(result.exitCode).toBe(0);
    expect(runs).toBe(2);
    const runCalls = stub.calls.filter((call) => call.args[0] === "run");
    expect(runCalls[0]?.args).toContain("--group-add");
    expect(runCalls[1]?.args).not.toContain("--group-add");
    expect(runCalls[1]?.args).toContain("--device=/dev/kfd");
    expect(runCalls[1]?.args).toContain("--device=/dev/dri");
    expect(stub.calls.some((call) => call.args[0] === "rm")).toBe(true);
  });

  test("a missing host group also strips operator-declared --group-add tokens", async () => {
    const stub = createStubDocker();
    let runs = 0;
    stub.on(stubDockerCommand("run"), () => {
      runs += 1;
      return runs === 1
        ? {
            exitCode: 1,
            stderr: "unable to find group video: no matching entries in group file",
          }
        : { stdout: "id\n" };
    });
    const runner = createDockerRunner({ process: stub.process, which: stub.which });
    const result = await runner.runContainer([
      "-d",
      "--name",
      "x",
      "--device=/dev/dri",
      "--group-add",
      "render",
      "--group-add=video",
      "img",
    ]);
    expect(result.exitCode).toBe(0);
    const runCalls = stub.calls.filter((call) => call.args[0] === "run");
    expect(runCalls).toHaveLength(2);
    expect(runCalls[1]?.args).toEqual(["run", "-d", "--name", "x", "--device=/dev/dri", "img"]);
  });
});

describe("docker container logs", () => {
  test("the bounded tail joins stdout then stderr, keeping a closing stderr traceback last", () => {
    expect(
      boundedDockerLogLines({ stdout: "INFO starting\n", stderr: "RuntimeError: boom\n" }),
    ).toEqual(["INFO starting", "RuntimeError: boom"]);
    expect(boundedDockerLogLines({ stdout: "", stderr: "only stderr\n" })).toEqual(["only stderr"]);
    expect(boundedDockerLogLines({ stdout: "only stdout\n", stderr: "" })).toEqual(["only stdout"]);
    expect(boundedDockerLogLines({ stdout: "", stderr: "" })).toEqual([]);
  });

  test("a chained failure excerpt anchors on the first exception, not only the wrapper tail", async () => {
    const stub = createStubDocker();
    const filler = Array.from(
      { length: 80 },
      (_, index) => `  File "wrapper.py", line ${index}, in frame${index}`,
    );
    stub.on(stubDockerCommand("logs"), {
      stderr: [
        "Traceback (most recent call last):",
        '  File "core.py", line 10, in <module>',
        "ValueError: root cause exploded here",
        ...filler,
        "RuntimeError: Engine core initialization failed. See root cause above.",
      ].join("\n"),
    });
    const runner = createDockerRunner({ process: stub.process, which: stub.which });
    const detail = await dockerContainerLogDetail(runner, "radium-vllm-x");
    expect(detail).toBeDefined();
    const joined = (detail ?? []).join("\n");
    expect(joined).toContain("ValueError: root cause exploded here");
    expect(joined).toContain("Engine core initialization failed");
    expect(joined).not.toContain("in frame50");
    expect(detail?.length).toBeLessThanOrEqual(48);
  });

  test("the failed-start excerpt carries stderr output, not just stdout", async () => {
    const stub = createStubDocker();
    stub.on(stubDockerCommand("logs"), {
      stdout: "",
      stderr: "Traceback (most recent call last):\nRuntimeError: Failed to infer device type\n",
    });
    const runner = createDockerRunner({ process: stub.process, which: stub.which });
    await expect(dockerContainerLogDetail(runner, "radium-vllm-x")).resolves.toEqual([
      "Traceback (most recent call last):",
      "RuntimeError: Failed to infer device type",
    ]);
  });
});

describe("docker helpers", () => {
  test("container slugs are deterministic and docker-safe", () => {
    expect(dockerContainerSlug("Qwen/Qwen2.5-7B-Instruct")).toBe("qwen-qwen2-5-7b-instruct");
    expect(dockerContainerSlug("org/My Model:Q4_K_M")).toBe("org-my-model-q4-k-m");
    expect(dockerContainerSlug("///")).toBe("model");
  });

  test("status text maps onto harmonized states", () => {
    expect(dockerStatusState("Up 2 minutes")).toBe("loaded");
    expect(dockerStatusState("Exited (0) 3 minutes ago")).toBe("stopped");
    expect(dockerStatusState("Created")).toBe("stopped");
    expect(dockerStatusState("Restarting (1) 5 seconds ago")).toBe("starting");
    expect(dockerStatusState("Removing")).toBe("removing");
    expect(dockerStatusState("")).toBe("unknown");
  });
});

describe("pollHttpOk", () => {
  test("fails fast when the injected clock jumps past the deadline", async () => {
    let tick = 0;
    let attempts = 0;
    const fetchFn: typeof fetch = Object.assign(
      async () => {
        attempts += 1;
        return new Response(null, { status: 503 });
      },
      { preconnect: async () => undefined },
    );
    const healthy = await pollHttpOk(fetchFn, ["http://127.0.0.1:1/health"], {
      now: () => {
        tick += 10_000;
        return tick;
      },
      timeoutMs: 30_000,
      intervalMs: 1,
    });
    expect(healthy).toBe(false);
    expect(attempts).toBeGreaterThan(1);
  });

  test("returns true as soon as any URL answers OK", async () => {
    const fetchFn: typeof fetch = Object.assign(
      async (input: string | URL | Request) => {
        const url = String(input);
        return new Response(null, { status: url.includes("/v1/models") ? 200 : 503 });
      },
      { preconnect: async () => undefined },
    );
    const healthy = await pollHttpOk(
      fetchFn,
      ["http://127.0.0.1:1/health", "http://127.0.0.1:1/v1/models"],
      { timeoutMs: 5_000, intervalMs: 1 },
    );
    expect(healthy).toBe(true);
  });

  test("stops at once when the liveness probe reports the engine died", async () => {
    let fetches = 0;
    const fetchFn: typeof fetch = Object.assign(
      async () => {
        fetches += 1;
        return new Response("", { status: 500 });
      },
      { preconnect: async () => undefined },
    );
    const healthy = await pollHttpOk(fetchFn, ["http://127.0.0.1:9/health"], {
      timeoutMs: 600_000,
      intervalMs: 10,
      stillRunning: async () => false,
    });
    expect(healthy).toBe(false);
    expect(fetches).toBe(1);
  });

  test("a still-running liveness probe keeps polling until the deadline", async () => {
    let tick = 0;
    const fetchFn: typeof fetch = Object.assign(async () => new Response("", { status: 500 }), {
      preconnect: async () => undefined,
    });
    const healthy = await pollHttpOk(fetchFn, ["http://127.0.0.1:9/health"], {
      timeoutMs: 1_000,
      intervalMs: 10,
      now: () => {
        tick += 600;
        return tick;
      },
      stillRunning: async () => true,
    });
    expect(healthy).toBe(false);
  });
});

describe("parseServingRequestGauges", () => {
  test("sums colon-spelled series across engine cores and ignores comments/other metrics", () => {
    const text = [
      "# HELP vllm:num_requests_running Number of requests in model execution batches.",
      "# TYPE vllm:num_requests_running gauge",
      'vllm:num_requests_running{model_name="org/model",engine="0"} 3.0',
      'vllm:num_requests_running{model_name="org/model",engine="1"} 2.0',
      'vllm:num_requests_waiting{model_name="org/model",engine="0"} 1.0',
      'vllm:generation_tokens_total{model_name="org/model"} 999.0',
      "http_requests_total 42",
    ].join("\n");
    expect(parseServingRequestGauges(text)).toEqual({ active: 5, waiting: 1 });
  });

  test("accepts underscore spelling and label-less series", () => {
    expect(
      parseServingRequestGauges("vllm_num_requests_running 4\nvllm_num_requests_waiting 0"),
    ).toEqual({
      active: 4,
      waiting: 0,
    });
  });

  test("absent gauges stay absent, never zero-filled", () => {
    expect(parseServingRequestGauges("# no metrics here\n")).toEqual({});
    expect(parseServingRequestGauges("")).toEqual({});
  });
});
