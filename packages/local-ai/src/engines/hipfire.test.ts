import { describe, expect, test } from "bun:test";

import { LocalAiError } from "../errors.js";
import type { OperationProgress, OwnedChild, ProcessRunner } from "../types.js";
import { createHipfireAdapter } from "./hipfire.js";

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
