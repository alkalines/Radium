import { describe, expect, test } from "bun:test";

import { LocalAiError } from "../errors.js";
import { estimateFootprint } from "../preflight.js";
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

  test("pull maps an unknown-model registry refusal to LOCAL_AI_UNSUPPORTED", async () => {
    const calls: ProcessCall[] = [];
    const adapter = createHipfireAdapter({
      fetch: unreachableFetch,
      which: () => "/fake/hipfire",
      process: recordingProcess(
        () => ({
          stdout: "",
          stderr: "hipfire: unknown model 'hf.co/prism-ml/Ternary-Bonsai-2.5-27B-GGUF:TQ1_0'",
          exitCode: 1,
        }),
        calls,
      ),
    });
    const code = await errorCodeOf(
      adapter.pull({ reference: "hf.co/prism-ml/Ternary-Bonsai-2.5-27B-GGUF:TQ1_0" }),
    );
    expect(code).toBe("LOCAL_AI_UNSUPPORTED");
    expect(calls).toEqual([
      {
        file: "/fake/hipfire",
        args: ["pull", "hf.co/prism-ml/Ternary-Bonsai-2.5-27B-GGUF:TQ1_0"],
      },
    ]);
  });

  test("list parses CLI text lines with names and sizes", async () => {
    const calls: ProcessCall[] = [];
    const adapter = createHipfireAdapter({
      fetch: unreachableFetch,
      which: () => "/fake/hipfire",
      process: recordingProcess(
        () => ({
          stdout: "Local models:\n\nqwen-hipfire 4.00 GB\nembedder 1.5GB\n",
          stderr: "",
          exitCode: 0,
        }),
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
    expect(calls[0]).toEqual({ file: "/fake/hipfire", args: ["list", "-j"] });
  });

  test("local fit reads installed headers only, isolates missing projections and caches probes", async () => {
    const calls: ProcessCall[] = [];
    const adapter = createHipfireAdapter({
      fetch: unreachableFetch,
      which: () => "/fake/hipfire",
      process: recordingProcess(
        (args) => ({
          stdout: JSON.stringify(
            args[0] === "list"
              ? {
                  models: [
                    { registry_tag: "qwen3.5:9b", size_bytes: 5000 },
                    { name: "other", size_bytes: 1000 },
                  ],
                }
              : {
                  schema: "hipfire-fit-1",
                  input: "qwen3.5:9b",
                  model: { installed: true },
                  plan: {
                    max_seq: 8192,
                    projection: {
                      model_ctx: 262144,
                      weights: 6000,
                      scratch: 1000,
                      page_rounding: 128,
                      bytes_per_token: 16512,
                      kv_mode: "fp8",
                    },
                  },
                },
          ),
          stderr: "",
          exitCode: 0,
        }),
        calls,
      ),
    });
    const [first, other] = await adapter.list();
    expect(first?.hipfireFit).toEqual({
      baseBytes: 7128,
      bytesPerToken: 16512,
      kvMode: "fp8",
      contextLength: 8192,
    });
    expect(first?.trainedMaxContext).toBe(262144);
    expect(other?.hipfireFit).toBeUndefined();
    expect((await adapter.list())[0]?.hipfireFit).toEqual(first?.hipfireFit);
    expect(calls.filter((call) => call.args[0] === "fit").map((call) => call.args)).toEqual([
      ["fit", "qwen3.5:9b", "--no-fetch", "-j"],
      ["fit", "other", "--no-fetch", "-j"],
    ]);
  });

  test("Docker inventory sizes an offline MQ checkpoint from its embedded config and ignores a truncated neighbour", async () => {
    const stub = createStubDocker();
    stub.on(stubDockerCommand("ps"), { stdout: "radium-hipfire Up 1 hour" });
    const prefix = Buffer.alloc(32);
    prefix.write("HFQM");
    prefix.writeUInt32LE(1, 4);
    prefix.writeUInt32LE(32, 16);
    prefix.writeUInt32LE(16777216, 24);
    const config = {
      text_config: {
        num_hidden_layers: 32,
        full_attention_interval: 4,
        num_key_value_heads: 4,
        head_dim: 256,
        max_position_embeddings: 262144,
      },
      notes: 'escaped " }',
    };
    const data = Buffer.concat([
      prefix,
      Buffer.from(
        `{"architecture":"qwen3_5","config":${JSON.stringify(config)},"tokenizer":"partial`,
      ),
    ]);
    const paths = [
      "/home/hipfire/.hipfire/models/qwen3.5-9b.mq6",
      "/home/hipfire/.hipfire/models/bad.mq4",
    ];
    stub.on(stubDockerCommand("exec"), ({ args }) => {
      if (args[2] === "od") {
        const bytes = args.at(-1) === paths[0] ? data : data.subarray(0, 90);
        return { stdout: bytes.toString("hex").match(/../g)?.join(" ") };
      }
      if (args[3] === "list")
        return {
          stdout: JSON.stringify({
            models: paths.map((path) => ({
              path,
              name: path.split("/").at(-1),
              size_bytes: 7296132096,
            })),
          }),
        };
      return { exitCode: 1 };
    });
    const adapter = createHipfireAdapter({
      which: stub.which,
      process: stub.process,
      fetch: unreachableFetch,
    });
    const [model, bad] = await adapter.list();
    expect(model?.trainedMaxContext).toBe(262144);
    expect(bad?.kv).toBeUndefined();
    const sizing = {
      engine: "hipfire",
      kv: model?.kv,
      weightsBytes: model?.sizeBytes,
      contextLength: 32768,
    } as const;
    expect(estimateFootprint({ ...sizing, kvCacheDtype: "fwht2" }).kvBytes).toBe(340 * 1024 ** 2);
    expect(estimateFootprint({ ...sizing, kvCacheDtype: "bf16" }).kvBytes).toBe(1024 ** 3);
  });

  test("list parses CLI JSON with registry tags and byte sizes", async () => {
    const calls: ProcessCall[] = [];
    const adapter = createHipfireAdapter({
      fetch: unreachableFetch,
      which: () => "/fake/hipfire",
      process: recordingProcess(
        () => ({
          stdout: JSON.stringify({
            models: [
              {
                name: "qwen3.8-27b.mq4-xts",
                path: "/home/hipfire/.hipfire/models/qwen3.8-27b.mq4-xts",
                size_bytes: 15_230_000_000,
                registry_tag: "qwen3.8:27b-mq4-xts",
              },
              {
                name: "custom-local.mq4",
                path: "/home/hipfire/.hipfire/models/custom-local.mq4",
                size_bytes: 42,
                registry_tag: null,
              },
            ],
            registry: [],
            registry_source: "bundled",
          }),
          stderr: "",
          exitCode: 0,
        }),
        calls,
      ),
    });
    const models = await adapter.list();
    expect(models).toHaveLength(2);
    expect(models[0]?.modelId).toBe("qwen3.8:27b-mq4-xts");
    expect(models[0]?.sizeBytes).toBe(15_230_000_000);
    expect(models[1]?.modelId).toBe("custom-local.mq4");
    expect(models[1]?.sizeBytes).toBe(42);
    // Hipfire's MQ files are converted bytes no other engine serves: the format is stated,
    // and the store file's extension names the quant.
    expect(models[0]?.format).toBe("hipfire");
    expect(models[0]?.quantVariant).toBe("mq4-xts");
    expect(models[1]?.format).toBe("hipfire");
    expect(models[1]?.quantVariant).toBe("mq4");
    expect(calls[0]).toEqual({ file: "/fake/hipfire", args: ["list", "-j"] });
  });

  test("catalogue parses the JSON registry with sizes, quants, and downloaded flags", async () => {
    const calls: ProcessCall[] = [];
    const adapter = createHipfireAdapter({
      fetch: unreachableFetch,
      which: () => "/fake/hipfire",
      process: recordingProcess(
        () => ({
          stdout: JSON.stringify({
            models: [],
            registry: [
              {
                tag: "qwen3.5:9b",
                name: "qwen3.5-9b.mq4",
                size_bytes: 5_310_000_000,
                quant: "mq4",
                downloaded: true,
              },
              {
                tag: "bonsai:27b-tq2",
                name: "bonsai-27b.tq2",
                size_bytes: 7_160_000_000,
                downloaded: false,
              },
              {
                tag: "qwen3.5:9b-draft",
                name: "qwen35-9b-dflash-mq4.hfq",
                size_bytes: 550_000_000,
                downloaded: false,
              },
            ],
            registry_source: "bundled",
          }),
          stderr: "",
          exitCode: 0,
        }),
        calls,
      ),
    });
    const entries = await adapter.catalogue?.();
    // The draft sidecar tag is not offered standalone: the base pull already fetches it.
    expect(entries).toEqual([
      {
        engine: "hipfire",
        tag: "qwen3.5:9b",
        name: "qwen3.5-9b.mq4",
        sizeBytes: 5_310_000_000,
        quantVariant: "mq4",
        downloaded: true,
      },
      {
        engine: "hipfire",
        tag: "bonsai:27b-tq2",
        name: "bonsai-27b.tq2",
        sizeBytes: 7_160_000_000,
        quantVariant: "tq2",
        downloaded: false,
      },
    ]);
    expect(calls).toEqual([{ file: "/fake/hipfire", args: ["list", "-r", "-j"] }]);
  });

  test("catalogue falls back to the text listing when JSON carries no registry", async () => {
    const calls: ProcessCall[] = [];
    const adapter = createHipfireAdapter({
      fetch: unreachableFetch,
      which: () => "/fake/hipfire",
      process: recordingProcess(
        (args) =>
          args.includes("-j")
            ? {
                stdout: JSON.stringify({ models: [], registry_source: "bundled" }),
                stderr: "",
                exitCode: 0,
              }
            : {
                stdout:
                  "Local models:\n\nAvailable models:\n\n qwen3.5:9b            5.31 GB MQ4; common default\n qwen3.5:27b-draft      0.92 GB draft [downloaded]\n",
                stderr: "",
                exitCode: 0,
              },
        calls,
      ),
    });
    const entries = await adapter.catalogue?.();
    expect(entries).toEqual([
      {
        engine: "hipfire",
        tag: "qwen3.5:9b",
        sizeBytes: 5_310_000_000,
        downloaded: false,
        description: "MQ4; common default",
      },
    ]);
    expect(calls).toEqual([
      { file: "/fake/hipfire", args: ["list", "-r", "-j"] },
      { file: "/fake/hipfire", args: ["list", "-r"] },
    ]);
  });

  test("catalogue is empty when no Hipfire CLI answers", async () => {
    const adapter = createHipfireAdapter({
      fetch: unreachableFetch,
      which: () => null,
      process: recordingProcess(
        () => ({ stdout: "", stderr: "docker: command not found", exitCode: 1 }),
        [],
      ),
    });
    expect(await adapter.catalogue?.()).toEqual([]);
  });

  test("catalogue reads the container CLI JSON when no host binary exists", async () => {
    const stub = createStubDocker();
    stub.on(stubDockerCommand("ps"), { stdout: "radium-hipfire Up 2 hours\n" });
    stub.on(stubDockerCommand("exec"), {
      stdout: JSON.stringify({
        models: [],
        registry: [
          {
            tag: "qwen3.5:4b",
            name: "qwen3.5-4b.mq4",
            size_bytes: 2_590_000_000,
            downloaded: false,
          },
        ],
      }),
      stderr: "",
      exitCode: 0,
    });
    const adapter = createHipfireAdapter({
      fetch: unreachableFetch,
      process: stub.process,
      which: stub.which,
    });
    const entries = await adapter.catalogue?.();
    expect(entries).toEqual([
      {
        engine: "hipfire",
        tag: "qwen3.5:4b",
        name: "qwen3.5-4b.mq4",
        sizeBytes: 2_590_000_000,
        quantVariant: "mq4",
        downloaded: false,
      },
    ]);
  });

  test("list reads the container CLI JSON when no host binary exists", async () => {
    const stub = createStubDocker();
    stub.on(stubDockerCommand("ps"), { stdout: "radium-hipfire Up 2 hours\n" });
    stub.on(stubDockerCommand("exec"), {
      stdout: JSON.stringify({
        models: [
          {
            name: "qwen3.5-9b.mq4",
            path: "/home/hipfire/.hipfire/models/qwen3.5-9b.mq4",
            size_bytes: 5_400_000_000,
            registry_tag: "qwen3.5:9b",
          },
        ],
        registry: [],
        registry_source: "bundled",
      }),
      stderr: "",
      exitCode: 0,
    });
    const adapter = createHipfireAdapter({
      fetch: unreachableFetch,
      process: stub.process,
      which: stub.which,
    });
    const models = await adapter.list();
    expect(models).toHaveLength(1);
    expect(models[0]?.modelId).toBe("qwen3.5:9b");
    expect(models[0]?.sizeBytes).toBe(5_400_000_000);
    expect(
      stub.calls.some(
        (call) =>
          call.args[0] === "exec" &&
          call.args[1] === "radium-hipfire" &&
          call.args[2] === "hipfire" &&
          call.args[3] === "list" &&
          call.args[4] === "-j",
      ),
    ).toBe(true);
  });

  test("list overlays daemon residency from /health (loaded, starting, unloaded, context)", async () => {
    const adapter = createHipfireAdapter({
      fetch: (async (input: unknown) => {
        if (String(input).endsWith("/health")) {
          return new Response(
            JSON.stringify({
              status: "ok",
              model: "qwen3.5:9b",
              loading_model: "bonsai:27b-tq2",
              n_ctx: 32768,
              token: "t",
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }) as unknown as typeof fetch,
      which: () => "/fake/hipfire",
      process: recordingProcess(
        () => ({
          stdout: JSON.stringify({
            models: [
              {
                name: "qwen3.5-9b.mq4",
                path: "/home/hipfire/.hipfire/models/qwen3.5-9b.mq4",
                size_bytes: 5_400_000_000,
                registry_tag: "qwen3.5:9b",
              },
              {
                name: "bonsai-27b.tq2",
                path: "/home/hipfire/.hipfire/models/bonsai-27b.tq2",
                size_bytes: 7_160_000_000,
                registry_tag: "bonsai:27b-tq2",
              },
              {
                name: "embedder.mq4",
                path: "/home/hipfire/.hipfire/models/embedder.mq4",
                size_bytes: 100,
                registry_tag: null,
              },
            ],
            registry: [],
            registry_source: "bundled",
          }),
          stderr: "",
          exitCode: 0,
        }),
        [],
      ),
    });
    const models = await adapter.list();
    expect(models.map((model) => [model.modelId, model.state])).toEqual([
      ["qwen3.5:9b", "loaded"],
      ["bonsai:27b-tq2", "starting"],
      ["embedder.mq4", "unloaded"],
    ]);
    expect(models[0]?.contextLength).toBe(32768);
  });

  test("list overlays the daemon-reported KV mode from /stats onto the resident model", async () => {
    const adapter = createHipfireAdapter({
      fetch: (async (input: unknown) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return new Response(JSON.stringify({ status: "ok", model: "qwen3.5:9b", token: "t" }), {
            status: 200,
          });
        }
        if (url.endsWith("/stats")) {
          return new Response(
            JSON.stringify({
              loaded_config: { model: "qwen3.5:9b", kv_mode: "q8", max_seq: 32768 },
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }) as unknown as typeof fetch,
      which: () => "/fake/hipfire",
      process: recordingProcess(
        () => ({
          stdout: JSON.stringify({
            models: [
              {
                name: "qwen3.5-9b.mq4",
                path: "/home/hipfire/.hipfire/models/qwen3.5-9b.mq4",
                size_bytes: 5_400_000_000,
                registry_tag: "qwen3.5:9b",
              },
            ],
            registry: [],
            registry_source: "bundled",
          }),
          stderr: "",
          exitCode: 0,
        }),
        [],
      ),
    });
    const models = await adapter.list();
    expect(models[0]?.state).toBe("loaded");
    expect(models[0]?.kvCacheDtype).toBe("q8");
    expect(models[0]?.contextLength).toBe(32768);
  });

  test("list reads the KV mode from the resident entry's load summary when /stats is absent", async () => {
    const adapter = createHipfireAdapter({
      fetch: (async (input: unknown) => {
        const url = String(input);
        if (url.endsWith("/stats")) {
          return new Response("not found", { status: 404 });
        }
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }) as unknown as typeof fetch,
      which: () => "/fake/hipfire",
      process: recordingProcess(
        () => ({
          stdout: JSON.stringify({
            models: [
              {
                name: "qwen3.5-9b.mq4",
                path: "/home/hipfire/.hipfire/models/qwen3.5-9b.mq4",
                size_bytes: 5_400_000_000,
                registry_tag: "qwen3.5:9b",
                load_summary: { kv: "fwht3", context: 32768 },
              },
            ],
            registry: [],
            registry_source: "bundled",
          }),
          stderr: "",
          exitCode: 0,
        }),
        [],
      ),
    });
    const models = await adapter.list();
    expect(models[0]?.kvCacheDtype).toBe("fwht3");
  });

  test("list parses load-summary facet prose for KV mode, served context, and trained maximum", async () => {
    // Current builds publish the facets as prose: a split `K=q8 V=q8` layout, a
    // backend-qualified `fp8 (vmm backend, automatic)`, and an admitted context with
    // its `model N` trained detail.
    const adapter = createHipfireAdapter({
      fetch: (async (input: unknown) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return new Response(JSON.stringify({ status: "ok", model: "qwen3.5:9b", token: "t" }), {
            status: 200,
          });
        }
        if (url.endsWith("/stats")) {
          return new Response("not found", { status: 404 });
        }
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }) as unknown as typeof fetch,
      which: () => "/fake/hipfire",
      process: recordingProcess(
        () => ({
          stdout: JSON.stringify({
            models: [
              {
                name: "qwen3.5-9b.mq4",
                path: "/home/hipfire/.hipfire/models/qwen3.5-9b.mq4",
                size_bytes: 5_400_000_000,
                registry_tag: "qwen3.5:9b",
                load_summary: {
                  kv: "K=q8 V=q8",
                  context: "262144 (auto: min(model 262144, card 504465))",
                },
              },
              {
                name: "qwen3.5-4b.mq4",
                path: "/home/hipfire/.hipfire/models/qwen3.5-4b.mq4",
                size_bytes: 2_600_000_000,
                registry_tag: "qwen3.5:4b",
                load_summary: { kv: "fp8 (vmm backend, automatic)", context: 32768 },
              },
            ],
            registry: [],
            registry_source: "bundled",
          }),
          stderr: "",
          exitCode: 0,
        }),
        [],
      ),
    });
    const models = await adapter.list();
    const nine = models.find((model) => model.modelId === "qwen3.5:9b");
    expect(nine?.kvCacheDtype).toBe("q8");
    expect(nine?.contextLength).toBe(262144);
    expect(nine?.trainedMaxContext).toBe(262144);
    const four = models.find((model) => model.modelId === "qwen3.5:4b");
    expect(four?.kvCacheDtype).toBe("fp8");
    expect(four?.contextLength).toBe(32768);
  });

  test("list enriches the resident CLI model from its HTTP load summary when fields are missing", async () => {
    // The CLI store listing carries no load facts; the resident entry alone carries
    // meta/load_summary over HTTP, and its facts overlay the CLI model.
    const adapter = createHipfireAdapter({
      fetch: (async (input: unknown) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return new Response(JSON.stringify({ status: "ok", model: "qwen3.5:9b", token: "t" }), {
            status: 200,
          });
        }
        if (url.endsWith("/stats")) {
          return new Response("not found", { status: 404 });
        }
        if (url.endsWith("/v1/models")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: "qwen3.5:9b",
                  load_summary: {
                    kv: "fp8 (vmm backend, automatic)",
                    context: "131072 (user-set; model 262144, card 504465)",
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }) as unknown as typeof fetch,
      which: () => "/fake/hipfire",
      process: recordingProcess(
        () => ({
          stdout: JSON.stringify({
            models: [
              {
                name: "qwen3.5-9b.mq4",
                path: "/home/hipfire/.hipfire/models/qwen3.5-9b.mq4",
                size_bytes: 5_400_000_000,
                registry_tag: "qwen3.5:9b",
              },
            ],
            registry: [],
            registry_source: "bundled",
          }),
          stderr: "",
          exitCode: 0,
        }),
        [],
      ),
    });
    const models = await adapter.list();
    expect(models[0]?.state).toBe("loaded");
    expect(models[0]?.kvCacheDtype).toBe("fp8");
    expect(models[0]?.contextLength).toBe(131072);
    expect(models[0]?.trainedMaxContext).toBe(262144);
  });

  test("list normalizes a differing split KV facet to the composite token", async () => {
    // The daemon log states the resolved layout (`K FWHT-2b 68B + V Q8 272B`): both axes
    // are allocated, so the composite token keeps both for the estimators' average.
    const adapter = createHipfireAdapter({
      fetch: (async (input: unknown) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return new Response(JSON.stringify({ status: "ok", model: "qwen3.5:9b", token: "t" }), {
            status: 200,
          });
        }
        if (url.endsWith("/stats")) {
          return new Response("not found", { status: 404 });
        }
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }) as unknown as typeof fetch,
      which: () => "/fake/hipfire",
      process: recordingProcess(
        () => ({
          stdout: JSON.stringify({
            models: [
              {
                name: "qwen3.5-9b.mq4",
                path: "/home/hipfire/.hipfire/models/qwen3.5-9b.mq4",
                size_bytes: 5_400_000_000,
                registry_tag: "qwen3.5:9b",
                load_summary: {
                  kv: "K=fwht2 V=q8 (legacy backend, automatic)",
                  context: "32768 (user-set; model 262144, card limits unknown)",
                },
              },
            ],
            registry: [],
            registry_source: "bundled",
          }),
          stderr: "",
          exitCode: 0,
        }),
        [],
      ),
    });
    const models = await adapter.list();
    expect(models[0]?.kvCacheDtype).toBe("fwht2+q8");
    expect(models[0]?.contextLength).toBe(32768);
    expect(models[0]?.trainedMaxContext).toBe(262144);
  });

  test("list prefers the load summary's resolved split layout over the /stats preset echo", async () => {
    const adapter = createHipfireAdapter({
      fetch: (async (input: unknown) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return new Response(JSON.stringify({ status: "ok", model: "qwen3.5:9b", token: "t" }), {
            status: 200,
          });
        }
        if (url.endsWith("/stats")) {
          return new Response(
            JSON.stringify({
              loaded_config: { model: "qwen3.5:9b", kv_mode: "fwht2", max_seq: 32768 },
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/v1/models")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: "qwen3.5:9b",
                  load_summary: {
                    kv: "K=fwht2 V=q8 (legacy backend, automatic)",
                    context: "32768 (user-set; model 262144)",
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }) as unknown as typeof fetch,
      which: () => "/fake/hipfire",
      process: recordingProcess(
        () => ({
          stdout: JSON.stringify({
            models: [
              {
                name: "qwen3.5-9b.mq4",
                path: "/home/hipfire/.hipfire/models/qwen3.5-9b.mq4",
                size_bytes: 5_400_000_000,
                registry_tag: "qwen3.5:9b",
              },
            ],
            registry: [],
            registry_source: "bundled",
          }),
          stderr: "",
          exitCode: 0,
        }),
        [],
      ),
    });
    const models = await adapter.list();
    expect(models[0]?.kvCacheDtype).toBe("fwht2+q8");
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
    expect(spawns).toEqual([{ file: "/fake/hipfire", args: ["serve", "--no-prewarm"] }]);
    await adapter.close();
    await adapter.close();
    expect(stops).toBe(1);
  });

  test("start passes a saved idle timeout to the owned daemon, and nothing when unset", async () => {
    let daemonUp = false;
    const spawns: Array<{ file: string; args: string[] }> = [];
    const child: OwnedChild = {
      pid: 778,
      async stop() {
        daemonUp = false;
      },
      onExit() {},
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
    // A saved value (0 = never unload) rides the spawn as upstream's own flag.
    await adapter.start(undefined, {
      profile: { engine: "hipfire", idleTimeoutSeconds: 0 },
    });
    expect(spawns).toEqual([
      { file: "/fake/hipfire", args: ["serve", "--no-prewarm", "--idle-timeout", "0"] },
    ]);
    await adapter.close();
    // Unset passes no flag: Hipfire's own configuration governs, exactly as before.
    await adapter.start(undefined);
    expect(spawns[1]).toEqual({ file: "/fake/hipfire", args: ["serve", "--no-prewarm"] });
    await adapter.close();
  });

  test("start restarts a running external daemon to apply saved serve settings, exactly once", async () => {
    // The daemon is already up (started outside this Worker process, so no applied
    // signature is known): a load carrying saved serve settings must restart it —
    // its start-time flags govern idle unload, context allocation, and KV precision —
    // and a second identical load must not restart again.
    let daemonUp = true;
    const calls: ProcessCall[] = [];
    const spawns: Array<{ file: string; args: string[] }> = [];
    const child: OwnedChild = {
      pid: 779,
      async stop() {
        daemonUp = false;
      },
      onExit() {},
    };
    const adapter = createHipfireAdapter({
      endpoints: { hipfire: "http://127.0.0.1:18000" },
      which: () => "/fake/hipfire",
      fetch: (async () =>
        daemonUp
          ? new Response(JSON.stringify({ data: [] }), { status: 200 })
          : new Response("down", { status: 503 })) as unknown as typeof fetch,
      process: recordingProcess(() => ({ stdout: "", stderr: "", exitCode: 0 }), calls),
      spawnOwned: (file, args) => {
        spawns.push({ file, args });
        daemonUp = true;
        return child;
      },
    });
    await adapter.start(undefined, {
      profile: {
        engine: "hipfire",
        contextLength: 8192,
        kvCacheDtype: "fwht3",
        idleTimeoutSeconds: 0,
      },
    });
    expect(calls).toEqual([{ file: "/fake/hipfire", args: ["stop"] }]);
    expect(spawns).toEqual([
      {
        file: "/fake/hipfire",
        args: [
          "serve",
          "--no-prewarm",
          "--max-seq",
          "8192",
          "--kv-mode",
          "fwht3",
          "--idle-timeout",
          "0",
        ],
      },
    ]);
    // The applied signature now matches: no second stop or spawn for the same settings.
    await adapter.start(undefined, {
      profile: {
        engine: "hipfire",
        contextLength: 8192,
        kvCacheDtype: "fwht3",
        idleTimeoutSeconds: 0,
      },
    });
    expect(calls).toHaveLength(1);
    expect(spawns).toHaveLength(1);
    await adapter.close();
  });

  test("start restarting an external daemon pre-warms the resident model, not the default", async () => {
    // A Radium-caused restart must restore whoever was resident: the capture reads
    // `/health` before the stop and rides the spawn as the serve positional, instead
    // of leaving Hipfire to pre-warm its configured default model.
    let daemonUp = true;
    const calls: ProcessCall[] = [];
    const spawns: Array<{ file: string; args: string[] }> = [];
    const child: OwnedChild = {
      pid: 780,
      async stop() {
        daemonUp = false;
      },
      onExit() {},
    };
    const adapter = createHipfireAdapter({
      endpoints: { hipfire: "http://127.0.0.1:11435" },
      which: () => "/fake/hipfire",
      fetch: (async (input: unknown) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return new Response(
            JSON.stringify({ status: "ok", model: "bonsai:27b-tq2", token: "t" }),
            { status: 200 },
          );
        }
        return daemonUp
          ? new Response(JSON.stringify({ data: [] }), { status: 200 })
          : new Response("down", { status: 503 });
      }) as unknown as typeof fetch,
      process: recordingProcess(() => ({ stdout: "", stderr: "", exitCode: 0 }), calls),
      spawnOwned: (file, args) => {
        spawns.push({ file, args });
        daemonUp = true;
        return child;
      },
    });
    await adapter.start(undefined, {
      profile: { engine: "hipfire", idleTimeoutSeconds: 0 },
    });
    expect(calls).toEqual([{ file: "/fake/hipfire", args: ["stop"] }]);
    expect(spawns).toEqual([
      { file: "/fake/hipfire", args: ["serve", "bonsai:27b-tq2", "--idle-timeout", "0"] },
    ]);
    await adapter.close();
  });

  // A fetch stub routing by path: /health answers the given sequence, /v1/models is up,
  // and chat completions are recorded (and answered per the script).
  function loadFetchStub(
    health: () => unknown,
    onChat: (body: unknown) => { status: number; body: unknown },
    probes: unknown[],
  ): typeof fetch {
    return (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/health")) {
        return new Response(JSON.stringify(health()), { status: 200 });
      }
      if (url.endsWith("/v1/chat/completions")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as unknown;
        probes.push(body);
        const answer = onChat(body);
        return new Response(JSON.stringify(answer.body), { status: answer.status });
      }
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }) as unknown as typeof fetch;
  }

  const loadListProcess = (): ProcessRunner =>
    recordingProcess(
      (args) =>
        args[0] === "list"
          ? {
              stdout: JSON.stringify({
                models: [
                  {
                    name: "bonsai-27b.tq2",
                    path: "/home/hipfire/.hipfire/models/bonsai-27b.tq2",
                    size_bytes: 7_160_000_000,
                    registry_tag: "bonsai:27b-tq2",
                  },
                ],
                registry: [],
                registry_source: "bundled",
              }),
              stderr: "",
              exitCode: 0,
            }
          : { stdout: "", stderr: "", exitCode: 0 },
      [],
    );

  test("load probes chat completions to switch the resident model", async () => {
    const probes: unknown[] = [];
    const adapter = createHipfireAdapter({
      fetch: loadFetchStub(
        () => ({ status: "ok", model: "qwen3.5:9b", loading_model: null, token: "t" }),
        () => ({ status: 200, body: { choices: [{ message: { content: "Hi" } }] } }),
        probes,
      ),
      which: () => "/fake/hipfire",
      process: loadListProcess(),
    });
    const info = await adapter.load("bonsai:27b-tq2");
    expect(info.modelId).toBe("bonsai:27b-tq2");
    expect(info.state).toBe("loaded");
    expect(probes).toHaveLength(1);
    expect(probes[0]).toMatchObject({ model: "bonsai:27b-tq2", max_tokens: 1, stream: false });
  });

  test("load maps a daemon unknown-model 404 to unsupported", async () => {
    const probes: unknown[] = [];
    const adapter = createHipfireAdapter({
      fetch: loadFetchStub(
        () => ({ status: "ok", model: null, loading_model: null, token: "t" }),
        () => ({
          status: 404,
          body: { error: { message: "unknown model 'nope:1b': run hipfire pull" } },
        }),
        probes,
      ),
      which: () => "/fake/hipfire",
      process: recordingProcess(
        () => ({
          stdout: JSON.stringify({ models: [], registry: [], registry_source: "bundled" }),
          stderr: "",
          exitCode: 0,
        }),
        [],
      ),
    });
    const code = await errorCodeOf(adapter.load("nope:1b"));
    expect(code).toBe("LOCAL_AI_UNSUPPORTED");
    expect(probes).toHaveLength(1);
  });

  test("load waits for an in-flight load of the same model instead of probing", async () => {
    const probes: unknown[] = [];
    let healthCalls = 0;
    const adapter = createHipfireAdapter({
      fetch: loadFetchStub(
        () => {
          healthCalls += 1;
          return healthCalls <= 2
            ? { status: "ok", model: null, loading_model: "bonsai:27b-tq2", token: "t" }
            : {
                status: "ok",
                model: "bonsai:27b-tq2",
                loading_model: null,
                n_ctx: 8192,
                token: "t",
              };
        },
        () => ({ status: 200, body: { choices: [{ message: { content: "Hi" } }] } }),
        probes,
      ),
      which: () => "/fake/hipfire",
      process: loadListProcess(),
    });
    const info = await adapter.load("bonsai:27b-tq2");
    expect(info.state).toBe("loaded");
    expect(info.contextLength).toBe(8192);
    expect(probes).toHaveLength(0);
  });

  test("load spawns the daemon pre-warming the model it loads", async () => {
    let daemonUp = false;
    const spawns: Array<{ file: string; args: string[] }> = [];
    const child: OwnedChild = {
      pid: 781,
      async stop() {
        daemonUp = false;
      },
      onExit() {},
    };
    const adapter = createHipfireAdapter({
      endpoints: { hipfire: "http://127.0.0.1:11435" },
      which: () => "/fake/hipfire",
      fetch: (async (input: unknown) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          if (!daemonUp) throw new Error("connection refused");
          return new Response(
            JSON.stringify({ status: "ok", model: "bonsai:27b-tq2", token: "t" }),
            { status: 200 },
          );
        }
        if (url.endsWith("/stats")) {
          return new Response("not found", { status: 404 });
        }
        return daemonUp
          ? new Response(JSON.stringify({ data: [] }), { status: 200 })
          : new Response("down", { status: 503 });
      }) as unknown as typeof fetch,
      process: loadListProcess(),
      spawnOwned: (file, args) => {
        spawns.push({ file, args });
        daemonUp = true;
        return child;
      },
    });
    const info = await adapter.load("bonsai:27b-tq2");
    expect(spawns).toEqual([{ file: "/fake/hipfire", args: ["serve", "bonsai:27b-tq2"] }]);
    expect(info.state).toBe("loaded");
    await adapter.close();
  });

  test("remove runs the CLI argv with -y (upstream rm cancels on closed stdin without it)", async () => {
    const calls: ProcessCall[] = [];
    const adapter = createHipfireAdapter({
      fetch: unreachableFetch,
      which: () => "/fake/hipfire",
      process: recordingProcess(() => ({ stdout: "", stderr: "", exitCode: 0 }), calls),
    });
    await adapter.remove("qwen-hipfire");
    expect(calls).toEqual([{ file: "/fake/hipfire", args: ["remove", "qwen-hipfire", "-y"] }]);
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
    expect(run?.args.slice(-2)).toEqual(["serve", "--no-prewarm"]);
    expect(run?.args).not.toContain("--idle-timeout");
  });

  test("docker mode carries a saved idle timeout on the container serve command", async () => {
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
    await adapter.start(undefined, {
      profile: { engine: "hipfire", runMode: "docker", idleTimeoutSeconds: 600 },
    });
    const run = stub.calls.find((call) => call.args[0] === "run");
    const imageAt = run?.args.indexOf("ghcr.io/warpfront/hipfire:latest") ?? -1;
    expect(imageAt).toBeGreaterThan(-1);
    expect(run?.args.slice(imageAt + 1)).toEqual([
      "serve",
      "--no-prewarm",
      "--idle-timeout",
      "600",
    ]);
  });

  test("docker mode recreates the container to apply saved serve settings, exactly once", async () => {
    // A container created before serve settings were saved keeps its creation command
    // until recreated: the next load with saved settings stops/removes/relaunches it
    // (volumes untouched), and a matching load after that recreates nothing.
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
    const bare = { engine: "hipfire", runMode: "docker" } as const;
    const tuned = {
      engine: "hipfire",
      runMode: "docker",
      contextLength: 16384,
      kvCacheDtype: "q8",
      idleTimeoutSeconds: 0,
    } as const;
    await adapter.start(undefined, { profile: bare });
    await adapter.start(undefined, { profile: tuned });
    const runs = stub.calls.filter((call) => call.args[0] === "run");
    expect(runs).toHaveLength(2);
    const imageAt = runs[1]?.args.indexOf("ghcr.io/warpfront/hipfire:latest") ?? -1;
    expect(runs[1]?.args.slice(imageAt + 1)).toEqual([
      "serve",
      "--no-prewarm",
      "--max-seq",
      "16384",
      "--kv-mode",
      "q8",
      "--idle-timeout",
      "0",
    ]);
    expect(
      stub.calls.some((call) => call.args[0] === "stop" && call.args[1] === "radium-hipfire"),
    ).toBe(true);
    expect(
      stub.calls.some((call) => call.args[0] === "rm" && call.args[1] === "radium-hipfire"),
    ).toBe(true);
    // The applied signature now matches: no second recreation for the same settings.
    await adapter.start(undefined, { profile: tuned });
    expect(stub.calls.filter((call) => call.args[0] === "run")).toHaveLength(2);
  });

  test("docker recreate pre-warms the resident model captured before the stop", async () => {
    let daemonUp = false;
    const stub = createStubDocker();
    stub.on(stubDockerCommand("run"), () => {
      daemonUp = true;
      return { stdout: "container-id\n", stderr: "", exitCode: 0 };
    });
    const adapter = createHipfireAdapter({
      endpoints: { hipfire: "http://127.0.0.1:11435" },
      process: stub.process,
      which: stub.which,
      fetch: (async (input: unknown) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return daemonUp
            ? new Response(JSON.stringify({ status: "ok", model: "qwen3.5:9b", token: "t" }), {
                status: 200,
              })
            : new Response("down", { status: 503 });
        }
        if (url.endsWith("/stats")) {
          return new Response("not found", { status: 404 });
        }
        return daemonUp
          ? new Response(JSON.stringify({ data: [] }), { status: 200 })
          : new Response("down", { status: 503 });
      }) as unknown as typeof fetch,
    });
    await adapter.start(undefined, { profile: { engine: "hipfire", runMode: "docker" } });
    await adapter.start(undefined, {
      profile: { engine: "hipfire", runMode: "docker", idleTimeoutSeconds: 0 },
    });
    const runs = stub.calls.filter((call) => call.args[0] === "run");
    expect(runs).toHaveLength(2);
    const imageAt = runs[1]?.args.indexOf("ghcr.io/warpfront/hipfire:latest") ?? -1;
    expect(runs[1]?.args.slice(imageAt + 1)).toEqual([
      "serve",
      "qwen3.5:9b",
      "--idle-timeout",
      "0",
    ]);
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
      ["exec", "radium-hipfire", "hipfire", "remove", "qwen-hipfire", "-y"],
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

  test("docker mode uninstall stops and removes the container and image, never volumes", async () => {
    const stub = createStubDocker();
    const adapter = createHipfireAdapter({
      fetch: unreachableFetch,
      process: stub.process,
      which: stub.which,
    });
    const result = await adapter.uninstall?.({ runMode: "docker" });
    expect(result).toEqual({ status: "uninstalled" });
    const lifecycle = stub.calls
      .map((call) => call.args)
      .filter(
        (args) =>
          args[0] === "stop" || args[0] === "rm" || (args[0] === "image" && args[1] === "rm"),
      );
    expect(lifecycle).toEqual([
      ["stop", "radium-hipfire"],
      ["rm", "radium-hipfire"],
      ["image", "rm", "ghcr.io/warpfront/hipfire:latest"],
    ]);
    // Models/config/kernels volumes are never removed by an uninstall.
    expect(stub.calls.some((call) => call.args[0] === "volume")).toBe(false);
    // Binary mode keeps today's owner-installer outcome.
    await expect(adapter.uninstall?.({})).rejects.toThrow("LOCAL_AI_UNSUPPORTED");
  });

  test("docker mode uninstall succeeds when the image was already removed by hand", async () => {
    const stub = createStubDocker();
    stub.on(stubDockerCommand("image"), {
      stdout: "",
      stderr: "Error response from daemon: No such image: ghcr.io/warpfront/hipfire:latest",
      exitCode: 1,
    });
    const adapter = createHipfireAdapter({
      fetch: unreachableFetch,
      process: stub.process,
      which: stub.which,
    });
    const result = await adapter.uninstall?.({ runMode: "docker" });
    expect(result).toEqual({ status: "uninstalled" });
  });

  test("model stop leaves a legacy Docker install idle with its original image and store", async () => {
    const stub = createStubDocker();
    let resident: string | null = "qwen";
    const image = `sha256:${"a".repeat(64)}`;
    stub.on(stubDockerCommand("inspect"), {
      stdout: JSON.stringify({
        cmd: ["serve"],
        image,
        mounts: [{ Type: "bind", Source: "/models", Destination: "/home/hipfire/.hipfire/models" }],
      }),
    });
    stub.on(stubDockerCommand("run"), ({ args }) => {
      if (args.includes("--no-prewarm")) resident = null;
      return {};
    });
    const adapter = createHipfireAdapter({
      process: stub.process,
      which: stub.which,
      fetch: (async (url: unknown) =>
        String(url).endsWith("/health")
          ? Response.json({ status: "ok", model: resident })
          : Response.json({ data: [{ id: "qwen" }, { id: "other" }] })) as unknown as typeof fetch,
    });
    const profile = { engine: "hipfire", runMode: "docker" } as const;
    await adapter.stop("other", { profile });
    expect(resident).toBe("qwen");
    await adapter.stop("qwen", { profile });
    expect(resident).toBeNull();
    const launch = stub.calls.find((call) => call.args[0] === "run");
    expect(launch?.args).toContain("/models:/home/hipfire/.hipfire/models");
    expect(launch?.args.slice(-3)).toEqual([image, "serve", "--no-prewarm"]);
    expect((await adapter.list()).map((model) => [model.modelId, model.state])).toEqual([
      ["qwen", "unloaded"],
      ["other", "unloaded"],
    ]);
  });

  test("failed inventory reads retain names without residency until a successful empty listing", async () => {
    let online = true;
    let installed = true;
    const adapter = createHipfireAdapter({
      which: () => null,
      fetch: (async (url: unknown) => {
        if (!online) throw new Error("offline");
        if (String(url).endsWith("/health"))
          return Response.json({ status: "ok", model: installed ? "qwen" : null, n_ctx: 8192 });
        return Response.json({ data: installed ? [{ id: "qwen" }] : [] });
      }) as unknown as typeof fetch,
    });
    expect((await adapter.list())[0]?.state).toBe("loaded");
    online = false;
    const [cached] = await adapter.list();
    expect(cached).toMatchObject({ modelId: "qwen", state: "unknown" });
    expect(cached?.contextLength).toBeUndefined();
    online = true;
    installed = false;
    expect(await adapter.list()).toEqual([]);
    online = false;
    expect(await errorCodeOf(adapter.list())).toBe("LOCAL_AI_ENGINE_UNAVAILABLE");
  });

  test("a listing HTTP frontend cannot mask a failed engine or a failed idle restart", async () => {
    const stub = createStubDocker();
    stub.on(stubDockerCommand("ps"), { stdout: "radium-hipfire Up 2 minutes" });
    stub.on(stubDockerCommand("inspect"), {
      stdout: JSON.stringify({ cmd: ["serve", "--no-prewarm"] }),
    });
    stub.on(stubDockerCommand("restart"), { exitCode: 1, stderr: "restart failed" });
    let healthy = false;
    const adapter = createHipfireAdapter({
      process: stub.process,
      which: stub.which,
      fetch: (async (url: unknown) =>
        String(url).endsWith("/health")
          ? Response.json(
              { status: healthy ? "ok" : "dead", model: "qwen" },
              { status: healthy ? 200 : 503 },
            )
          : Response.json({ data: [{ id: "qwen" }] })) as unknown as typeof fetch,
    });
    expect(await adapter.detect()).toMatchObject({
      available: false,
      reason: "docker-unresponsive",
    });
    healthy = true;
    expect(await errorCodeOf(adapter.unload("qwen"))).toBe("LOCAL_AI_ENGINE_UNAVAILABLE");
  });

  test("a stopped daemon starts in place and only becomes available after health succeeds", async () => {
    let up = false;
    const stub = createStubDocker();
    stub.on(stubDockerCommand("ps"), {
      stdout: "radium-hipfire Exited (0) 3 minutes ago\n",
      stderr: "",
      exitCode: 0,
    });
    stub.on(stubDockerCommand("start"), () => {
      up = true;
      return { stdout: "radium-hipfire", stderr: "", exitCode: 0 };
    });
    const adapter = createHipfireAdapter({
      process: stub.process,
      which: stub.which,
      fetch: (async () =>
        up
          ? Response.json({ data: [] })
          : new Response("down", { status: 503 })) as unknown as typeof fetch,
    });
    expect(await adapter.detect()).toMatchObject({ available: false, reason: "docker-stopped" });
    const profile = { engine: "hipfire", runMode: "docker", contextLength: 8192 } as const;
    await adapter.start(undefined, { profile, dockerAction: "start" });
    expect((await adapter.detect()).available).toBe(true);
    await adapter.start(undefined, { profile, dockerAction: "restart" });
    expect(
      stub.calls
        .filter((call) => ["start", "restart", "run", "rm"].includes(call.args[0] ?? ""))
        .map((call) => call.args),
    ).toEqual([["start", "radium-hipfire"]]);
  });

  test("a failed health check on a running container offers restart and surfaces Docker refusal", async () => {
    const stub = createStubDocker();
    stub.on(stubDockerCommand("ps"), {
      stdout: "radium-hipfire Up 2 minutes",
      stderr: "",
      exitCode: 0,
    });
    stub.on(stubDockerCommand("restart"), {
      stdout: "",
      stderr: "container restart failed",
      exitCode: 1,
    });
    const adapter = createHipfireAdapter({
      fetch: unreachableFetch,
      process: stub.process,
      which: stub.which,
    });
    expect(await adapter.detect()).toMatchObject({
      available: false,
      reason: "docker-unresponsive",
    });
    await expect(
      adapter.start(undefined, {
        dockerAction: "restart",
        profile: { engine: "hipfire", runMode: "docker" },
      }),
    ).rejects.toMatchObject({
      code: "LOCAL_AI_ENGINE_UNAVAILABLE",
      detail: ["container restart failed"],
    });
  });

  test("detect distinguishes a pulled Docker image from an absent installation", async () => {
    const presentStub = createStubDocker();
    const present = createHipfireAdapter({
      fetch: unreachableFetch,
      process: presentStub.process,
      which: presentStub.which,
    });
    expect(await present.detect()).toMatchObject({ available: false, reason: "docker-stopped" });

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
