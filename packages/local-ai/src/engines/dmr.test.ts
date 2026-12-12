import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LocalAiError } from "../errors.js";
import type { OperationProgress } from "../types.js";
import { createDmrAdapter } from "./dmr.js";
import { recordOf, stringOf } from "./http.js";

let server: Server | undefined;

interface RecordedRequest {
  method: string;
  url: string;
  body: string;
  headers: IncomingMessage["headers"];
}

const requests: RecordedRequest[] = [];

/** Resident runners the stub's `/engines/ps` reports; empty unless a test sets it. */
let psEntries: unknown[] = [];

/** Configurations the stub's `GET /engines/_configure` reports; empty unless a test sets it. */
let configureEntries: unknown[] = [];

/** When true, the stub refuses `POST /engines/_configure` the way an active runner does (409). */
let configureRefused = false;

afterEach(async () => {
  await stopStub();
  requests.length = 0;
  psEntries = [];
  configureEntries = [];
  configureRefused = false;
});

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "content-type": "application/json", connection: "close" });
  res.end(JSON.stringify(value));
}

async function readBody(req: IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  for await (const part of req) parts.push(Buffer.from(part as Buffer));
  return Buffer.concat(parts).toString();
}

async function startStub(): Promise<string> {
  server = createServer((req, res) => {
    void handle(req, res);
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", () => listening.resolve());
  await listening.promise;
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("stub server did not bind");
  }
  return `http://127.0.0.1:${address.port}`;
}

async function stopStub(): Promise<void> {
  if (server === undefined) return;
  const current = server;
  server = undefined;
  const closed = Promise.withResolvers<void>();
  current.close(() => closed.resolve());
  await closed.promise;
}

/** The stub's `_configure` routes: configured sizes to read back, refusals when a test sets one. */
function handleConfigureRoute(req: IncomingMessage, res: ServerResponse, url: string): boolean {
  if (req.method === "GET" && url === "/engines/_configure") {
    sendJson(res, 200, configureEntries);
    return true;
  }
  if (req.method === "POST" && url === "/engines/_configure") {
    if (configureRefused) {
      res.writeHead(409, { "content-type": "text/plain; charset=utf-8", connection: "close" });
      res.end("runner already active for this model");
    } else {
      sendJson(res, 202, {});
    }
    return true;
  }
  return false;
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = req.url ?? "";
  const body = await readBody(req);
  requests.push({ method: req.method ?? "", url, body, headers: req.headers });
  if (req.method === "GET" && url === "/engines/v1/models") {
    sendJson(res, 200, { version: "0.4.2", data: [] });
    return;
  }
  if (req.method === "GET" && url === "/models") {
    // The real native payload shape: content-digest id, human tag, human-readable config size.
    sendJson(res, 200, [
      {
        id: `sha256:${"a".repeat(64)}`,
        tags: ["ai/qwen2.5-coder"],
        created: 1745698622,
        config: {
          format: "gguf",
          quantization: "Q4_K_M",
          parameters: "7B",
          architecture: "llama",
          size: "12.3 KiB",
        },
      },
      { id: "embed/model", sizeBytes: 999 },
    ]);
    return;
  }
  if (req.method === "POST" && url === "/models/create") {
    sendJson(res, 201, { name: "ai/qwen2.5-coder" });
    return;
  }
  if (req.method === "GET" && url === "/models/ai/qwen2.5-coder") {
    sendJson(res, 200, {
      id: `sha256:${"a".repeat(64)}`,
      tags: ["ai/qwen2.5-coder"],
      created: 1745698622,
      config: {
        format: "gguf",
        quantization: "Q4_K_M",
        architecture: "llama",
        size: "12.3 KiB",
      },
    });
    return;
  }
  if (req.method === "GET" && url === "/engines/ps") {
    sendJson(res, 200, psEntries);
    return;
  }
  if (req.method === "GET" && url === "/engines/df") {
    sendJson(res, 200, { models_disk_usage: 1000, default_backend_disk_usage: 250 });
    return;
  }
  if (req.method === "POST" && url === "/engines/v1/chat/completions") {
    // The preload-only load path: success is an empty 200 (no generation), and a model the
    // backend cannot serve refuses with plain text, as the real scheduler does.
    const requested = stringOf(recordOf(JSON.parse(body) as unknown)?.model);
    if (requested === "ai/broken-ocr") {
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8", connection: "close" });
      res.end(
        "unable to load runner: unknown architecture 'deepseek2-ocr': not supported by this llama.cpp build\n" +
          "llama-model-loader: error loading model",
      );
      return;
    }
    res.writeHead(200, { connection: "close" });
    res.end();
    return;
  }
  if (req.method === "POST" && url === "/engines/unload") {
    sendJson(res, 200, { unloaded_runners: 1 });
    return;
  }
  if (handleConfigureRoute(req, res, url)) return;
  sendJson(res, 404, { error: "not found" });
}

describe("docker model runner adapter", () => {
  test("detect reports available with the exposed version", async () => {
    const base = await startStub();
    const adapter = createDmrAdapter({ endpoints: { "docker-model-runner": base } });
    const detection = await adapter.detect();
    expect(detection.available).toBe(true);
    expect(detection.version).toBe("0.4.2");
    expect(detection.reason).toBeUndefined();
    expect(detection.endpoint?.url).toBe(`${base}/engines/v1`);
  });

  test("list maps native entries, digests, sizes, and capabilities", async () => {
    const base = await startStub();
    const adapter = createDmrAdapter({ endpoints: { "docker-model-runner": base } });
    const models = await adapter.list();
    expect(models).toHaveLength(2);
    // Identity is the tag, not the sha256 id DMR addresses the content by.
    expect(models[0]?.modelId).toBe("ai/qwen2.5-coder");
    expect(models[0]?.name).toBe("ai/qwen2.5-coder");
    expect(models[0]?.digest).toBe("a".repeat(64));
    expect(models[0]?.sizeBytes).toBe(12_595);
    expect(models[0]?.format).toBe("gguf");
    expect(models[0]?.architecture).toBe("llama");
    expect(models[0]?.quantVariant).toBe("Q4_K_M");
    expect(models[0]?.capabilities).toEqual(["chat"]);
    expect(models[0]?.capabilitiesKnown).toBe(true);
    expect(models[0]?.state).toBe("unloaded");
    expect(models[1]?.modelId).toBe("embed/model");
    expect(models[1]?.capabilitiesKnown).toBe(false);
  });

  test("pull posts to the native create endpoint and returns the listed model", async () => {
    const base = await startStub();
    const adapter = createDmrAdapter({ endpoints: { "docker-model-runner": base } });
    const progress: OperationProgress[] = [];
    const model = await adapter.pull({
      reference: "ai/qwen2.5-coder",
      onProgress: (entry) => progress.push(entry),
    });
    expect(model.modelId).toBe("ai/qwen2.5-coder");
    expect(progress.map((entry) => entry.state)).toEqual(["running", "succeeded"]);
    const create = requests.find((entry) => entry.url === "/models/create");
    expect(create?.method).toBe("POST");
    expect(JSON.parse(create?.body ?? "{}") as unknown).toEqual({
      from: "ai/qwen2.5-coder",
    });
  });

  test("list reports a resident runner's model loaded from /engines/ps", async () => {
    const base = await startStub();
    psEntries = [
      {
        backend_name: "llama.cpp",
        model_name: "ai/qwen2.5-coder",
        mode: "completion",
        last_used: "2026-12-09T17:45:20.556455761Z",
      },
    ];
    const adapter = createDmrAdapter({ endpoints: { "docker-model-runner": base } });
    const models = await adapter.list();
    expect(models[0]?.state).toBe("loaded");
    expect(models[1]?.state).toBe("unloaded");
  });

  test("load preloads through the preload-only inference request and reports loaded", async () => {
    const base = await startStub();
    const adapter = createDmrAdapter({ endpoints: { "docker-model-runner": base } });
    const model = await adapter.load("ai/qwen2.5-coder");
    expect(model.state).toBe("loaded");
    const preload = requests.find(
      (entry) => entry.method === "POST" && entry.url === "/engines/v1/chat/completions",
    );
    expect(preload?.headers["x-preload-only"]).toBe("true");
    expect(JSON.parse(preload?.body ?? "{}") as unknown).toEqual({ model: "ai/qwen2.5-coder" });
    // The invented native suffixes are never called.
    expect(requests.some((entry) => entry.url === "/models/ai/qwen2.5-coder/load")).toBe(false);
  });

  test("load with a profile context configures the runner before preloading", async () => {
    const base = await startStub();
    const adapter = createDmrAdapter({ endpoints: { "docker-model-runner": base } });
    const model = await adapter.load("ai/qwen2.5-coder", {
      profile: { engine: "docker-model-runner", contextLength: 8192 },
    });
    expect(model.state).toBe("loaded");
    expect(model.contextLength).toBe(8192);
    const configure = requests.find(
      (entry) => entry.method === "POST" && entry.url === "/engines/_configure",
    );
    expect(configure).toBeDefined();
    expect(JSON.parse(configure?.body ?? "{}") as unknown).toEqual({
      model: "ai/qwen2.5-coder",
      "context-size": 8192,
    });
    const configureIndex = requests.indexOf(configure as RecordedRequest);
    const preloadIndex = requests.findIndex(
      (entry) => entry.method === "POST" && entry.url === "/engines/v1/chat/completions",
    );
    expect(preloadIndex).toBeGreaterThan(configureIndex);
    // Without a profile context, no configure call is made at all.
    requests.length = 0;
    await adapter.load("ai/qwen2.5-coder");
    expect(
      requests.some((entry) => entry.method === "POST" && entry.url === "/engines/_configure"),
    ).toBe(false);
  });

  test("a configure refusal fails the load without preloading, with the engine's text", async () => {
    const base = await startStub();
    configureRefused = true;
    const adapter = createDmrAdapter({ endpoints: { "docker-model-runner": base } });
    const failure = await adapter
      .load("ai/qwen2.5-coder", {
        profile: { engine: "docker-model-runner", contextLength: 8192 },
      })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(LocalAiError);
    expect((failure as LocalAiError).code).toBe("LOCAL_AI_FAILED");
    expect((failure as LocalAiError).detail).toEqual(["runner already active for this model"]);
    expect(requests.some((entry) => entry.url === "/engines/v1/chat/completions")).toBe(false);
  });

  test("list crosses in the configured context size by tag and digest", async () => {
    const base = await startStub();
    configureEntries = [
      {
        Model: "ai/qwen2.5-coder",
        ModelID: `sha256:${"a".repeat(64)}`,
        Config: { "context-size": 16384 },
      },
      { model: "embed/model", config: { ContextSize: 2048 } },
    ];
    const adapter = createDmrAdapter({ endpoints: { "docker-model-runner": base } });
    const models = await adapter.list();
    expect(models[0]?.contextLength).toBe(16384);
    expect(models[1]?.contextLength).toBe(2048);
  });

  test("unload posts to /engines/unload with the tag and reports unloaded", async () => {
    const base = await startStub();
    const adapter = createDmrAdapter({ endpoints: { "docker-model-runner": base } });
    const model = await adapter.unload("ai/qwen2.5-coder");
    expect(model.state).toBe("unloaded");
    const unload = requests.find(
      (entry) => entry.method === "POST" && entry.url === "/engines/unload",
    );
    expect(JSON.parse(unload?.body ?? "{}") as unknown).toEqual({
      models: ["ai/qwen2.5-coder"],
    });
    expect(requests.some((entry) => entry.url === "/models/ai/qwen2.5-coder/unload")).toBe(false);
    expect(adapter.capabilityMatrix().unloadSupport).toBe("native");
  });

  test("a load refusal carries the engine's own explanation beside the fixed code", async () => {
    const base = await startStub();
    const adapter = createDmrAdapter({ endpoints: { "docker-model-runner": base } });
    const failure = await adapter.load("ai/broken-ocr").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(LocalAiError);
    const localAiFailure = failure as LocalAiError;
    expect(localAiFailure.code).toBe("LOCAL_AI_FAILED");
    expect(localAiFailure.message).toBe("LOCAL_AI_FAILED");
    expect(localAiFailure.detail).toEqual([
      "unable to load runner: unknown architecture 'deepseek2-ocr': not supported by this llama.cpp build",
      "llama-model-loader: error loading model",
    ]);
  });

  test("a discovered home store stamps each model's extracted bundle directory", async () => {
    const base = await startStub();
    const home = await mkdtemp(join(tmpdir(), "dmr-home-"));
    try {
      const bundleDir = join(
        home,
        ".docker",
        "models",
        "bundles",
        "sha256",
        "a".repeat(64),
        "model",
      );
      await mkdir(bundleDir, { recursive: true });
      await writeFile(join(bundleDir, "model.safetensors"), "weights");
      await writeFile(join(bundleDir, "config.json"), "{}");
      const adapter = createDmrAdapter({
        endpoints: { "docker-model-runner": base },
        homeDir: home,
        env: {},
      });
      const models = await adapter.list();
      expect(models[0]?.storePath).toBe(bundleDir);
      expect(models[1]?.storePath).toBeUndefined();
      const root = await adapter.storeRoot();
      expect(root).toMatchObject({
        engine: "docker-model-runner",
        relocatable: false,
        root: join(home, ".docker", "models"),
        bytesUsed: 1250,
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("storeRoot sums the /engines/df model-store and backend bytes", async () => {
    const base = await startStub();
    const adapter = createDmrAdapter({ endpoints: { "docker-model-runner": base } });
    expect(await adapter.storeRoot()).toEqual({
      engine: "docker-model-runner",
      relocatable: false,
      bytesUsed: 1250,
    });
  });

  test("a non-loopback base is refused without any request", async () => {
    let fetchCalls = 0;
    const adapter = createDmrAdapter({
      endpoints: { "docker-model-runner": "http://203.0.113.10:12434" },
      fetch: (async () => {
        fetchCalls += 1;
        throw new Error("must not be called");
      }) as unknown as typeof fetch,
    });
    const detection = await adapter.detect();
    expect(detection.available).toBe(false);
    expect(detection.reason).toBe("non-loopback-refused");
    expect(fetchCalls).toBe(0);
    expect(await adapter.health()).toBe(false);
    expect(fetchCalls).toBe(0);
  });
});
