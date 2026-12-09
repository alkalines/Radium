import { describe, expect, test } from "bun:test";

import { LocalAiError } from "../errors.js";
import type { OperationProgress, OwnedChild, ProcessRunner } from "../types.js";
import { createHipfireAdapter } from "./hipfire.js";
import { createStubDocker, stubDockerCommand } from "./stub-docker.js";

interface ProcessCall {
  file: string;
  args: string[];
}

const unreachableFetch = (async () => {
  throw new Error("connection refused");
}) as unknown as typeof fetch;

function recordingProcess(
  handler: (args: string[]) => { stdout: string; stderr: string; exitCode: number },
  calls: ProcessCall[],
): ProcessRunner {
  return {
    async run(file, args) {
      calls.push({ file, args });
      return handler(args);
    },
  };
}

async function errorCodeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof LocalAiError) return error.code;
    throw error;
  }
  return undefined;
}

describe("hipfire adapter", () => {
  test("pull maps a ROCm stderr failure to LOCAL_AI_UNSUPPORTED", async () => {
    const calls: ProcessCall[] = [];
    const adapter = createHipfireAdapter({
      fetch: unreachableFetch,
      which: () => "/fake/hipfire",
      process: recordingProcess(
        () => ({ stdout: "", stderr: "ROCm is not supported on this GPU", exitCode: 1 }),
        calls,
      ),
    });
    const code = await errorCodeOf(adapter.pull({ reference: "org/model:Q4" }));
    expect(code).toBe("LOCAL_AI_UNSUPPORTED");
    expect(calls).toEqual([{ file: "/fake/hipfire", args: ["pull", "org/model:Q4"] }]);
  });

  test("list parses CLI text lines with names and sizes", async () => {
    const calls: ProcessCall[] = [];
    const adapter = createHipfireAdapter({
      fetch: unreachableFetch,
      which: () => "/fake/hipfire",
      process: recordingProcess(
        () => ({ stdout: "qwen-hipfire 4294967296\nembedder 1.5GB\n", stderr: "", exitCode: 0 }),
        calls,
      ),
    });
    const models = await adapter.list();
    expect(models).toHaveLength(2);
    expect(models[0]?.modelId).toBe("qwen-hipfire");
    expect(models[0]?.sizeBytes).toBe(4294967296);
    expect(models[0]?.capabilities).toEqual(["chat"]);
    expect(models[0]?.capabilitiesKnown).toBe(true);
    expect(models[1]?.sizeBytes).toBe(1610612736);
    expect(calls).toEqual([{ file: "/fake/hipfire", args: ["list"] }]);
  });

  test("pull runs the CLI argv and returns the listed model", async () => {
    const calls: ProcessCall[] = [];
    const adapter = createHipfireAdapter({
      fetch: unreachableFetch,
      which: () => "/fake/hipfire",
      process: recordingProcess(
        (args) =>
          args[0] === "pull"
            ? { stdout: "done\n", stderr: "", exitCode: 0 }
            : { stdout: "pulled-model 100\n", stderr: "", exitCode: 0 },
        calls,
      ),
    });
    const progress: OperationProgress[] = [];
    const model = await adapter.pull({
      reference: "pulled-model",
      onProgress: (entry) => progress.push(entry),
    });
    expect(model.modelId).toBe("pulled-model");
    expect(model.sizeBytes).toBe(100);
    expect(progress.map((entry) => entry.state)).toEqual(["running", "succeeded"]);
    expect(calls[0]).toEqual({ file: "/fake/hipfire", args: ["pull", "pulled-model"] });
  });

  test("start spawns the daemon only when health fails, and close stops it once", async () => {
    let daemonUp = false;
    let stops = 0;
    const spawns: Array<{ file: string; args: string[] }> = [];
    const child: OwnedChild = {
      pid: 777,
      async stop() {
        stops += 1;
      },
      onExit() {
        // The fake daemon exits only when stop() is called by the adapter under test.
      },
    };
    const adapter = createHipfireAdapter({
      endpoints: { hipfire: "http://127.0.0.1:18000" },
      which: () => "/fake/hipfire",
      fetch: (async () =>
        daemonUp
          ? new Response(JSON.stringify({ data: [] }), { status: 200 })
          : new Response("down", { status: 503 })) as unknown as typeof fetch,
      spawnOwned: (file, args) => {
        spawns.push({ file, args });
        daemonUp = true;
        return child;
      },
    });
    expect(await adapter.start(undefined)).toBeNull();
    expect(spawns).toEqual([{ file: "/fake/hipfire", args: ["serve"] }]);
    await adapter.close();
    await adapter.close();
    expect(stops).toBe(1);
  });

  test("remove runs the CLI argv", async () => {
    const calls: ProcessCall[] = [];
    const adapter = createHipfireAdapter({
      fetch: unreachableFetch,
      which: () => "/fake/hipfire",
      process: recordingProcess(() => ({ stdout: "", stderr: "", exitCode: 0 }), calls),
    });
    await adapter.remove("qwen-hipfire");
    expect(calls).toEqual([{ file: "/fake/hipfire", args: ["remove", "qwen-hipfire"] }]);
  });

  test("docker mode starts the Radium container with ROCm passthrough and volumes", async () => {
    let daemonUp = false;
    const stub = createStubDocker();
    stub.on(stubDockerCommand("run"), () => {
      daemonUp = true;
      return { stdout: "container-id\n", stderr: "", exitCode: 0 };
    });
    const adapter = createHipfireAdapter({
      endpoints: { hipfire: "http://127.0.0.1:18000" },
      process: stub.process,
      which: stub.which,
      fetch: (async () =>
        daemonUp
          ? new Response(JSON.stringify({ data: [] }), { status: 200 })
          : new Response("down", { status: 503 })) as unknown as typeof fetch,
    });
    await adapter.start(undefined, { profile: { engine: "hipfire", runMode: "docker" } });
    const run = stub.calls.find((call) => call.args[0] === "run");
    expect(run?.args).toContain("radium-hipfire");
    expect(run?.args).toContain("/dev/kfd");
    expect(run?.args).toContain("/dev/dri");
    expect(run?.args).toContain("seccomp=unconfined");
    expect(run?.args).toContain("HIPFIRE_HOST=0.0.0.0");
    expect(run?.args).toContain("127.0.0.1:18000:11435");
    expect(run?.args).toContain("radium-hipfire-models:/home/hipfire/.hipfire/models");
    expect(run?.args).toContain("radium-hipfire-config:/home/hipfire/.hipfire");
    expect(run?.args).toContain("ghcr.io/warpfront/hipfire:latest");
  });

  test("docker mode pulls and removes inside the container via docker exec", async () => {
    const stub = createStubDocker();
    stub.on(stubDockerCommand("exec"), { stdout: "done\n", stderr: "", exitCode: 0 });
    const adapter = createHipfireAdapter({
      endpoints: { hipfire: "http://127.0.0.1:18001" },
      process: stub.process,
      which: stub.which,
      // Serving already (container up): ensure-serving returns on the first health read.
      fetch: (async () =>
        new Response(JSON.stringify({ data: [] }), { status: 200 })) as unknown as typeof fetch,
    });
    const profile = { engine: "hipfire", runMode: "docker" } as const;
    const model = await adapter.pull({ reference: "qwen-hipfire", profile });
    expect(model.modelId).toBe("qwen-hipfire");
    await adapter.remove("qwen-hipfire", { profile });
    const execs = stub.calls.filter((call) => call.args[0] === "exec");
    expect(execs.map((call) => call.args)).toEqual([
      ["exec", "radium-hipfire", "hipfire", "pull", "qwen-hipfire"],
      ["exec", "radium-hipfire", "hipfire", "remove", "qwen-hipfire"],
    ]);
  });

  test("docker mode install pulls the published image instead of instructions", async () => {
    const stub = createStubDocker();
    const adapter = createHipfireAdapter({
      fetch: unreachableFetch,
      process: stub.process,
      which: stub.which,
    });
    await adapter.install?.({ runMode: "docker" });
    const pull = stub.calls.find((call) => call.args[0] === "pull");
    expect(pull?.args).toEqual(["pull", "ghcr.io/warpfront/hipfire:latest"]);
    // Binary mode keeps today's instructions-only outcome.
    await expect(adapter.install?.({})).rejects.toThrow("LOCAL_AI_UNSUPPORTED");
  });

  test("detect reports available from a pulled Docker image alone, unavailable without one", async () => {
    const presentStub = createStubDocker();
    const present = createHipfireAdapter({
      fetch: unreachableFetch,
      process: presentStub.process,
      which: presentStub.which,
    });
    expect((await present.detect()).available).toBe(true);

    const absentStub = createStubDocker();
    absentStub.on(stubDockerCommand("image"), {
      stdout: "",
      stderr: "No such image: ghcr.io/warpfront/hipfire:latest",
      exitCode: 1,
    });
    const absent = createHipfireAdapter({
      fetch: unreachableFetch,
      process: absentStub.process,
      which: absentStub.which,
    });
    const detection = await absent.detect();
    expect(detection.available).toBe(false);
    expect(detection.reason).toBe("binary-missing");
  });

  test("detect reports binary-missing when neither daemon nor binary exists", async () => {
    const adapter = createHipfireAdapter({
      fetch: unreachableFetch,
      which: () => null,
    });
    const detection = await adapter.detect();
    expect(detection.available).toBe(false);
    expect(detection.reason).toBe("binary-missing");
    expect(detection.unloadSupport).toBe("stop-mapped");
  });
});
