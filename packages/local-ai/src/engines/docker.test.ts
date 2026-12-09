import { describe, expect, test } from "bun:test";

import { LocalAiError } from "../errors.js";
import {
  DOCKER_PS_FORMAT,
  createDockerRunner,
  dockerContainerSlug,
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
