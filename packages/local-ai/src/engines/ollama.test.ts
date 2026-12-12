import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LocalAiError } from "../errors.js";
import type { OperationProgress, OwnedChild } from "../types.js";
import { createOllamaAdapter } from "./ollama.js";
import { createStubDocker, stubDockerCommand } from "./stub-docker.js";

let server: Server | undefined;
let served = true;

interface RecordedRequest {
  method: string;
  url: string;
  body: string;
}

const requests: RecordedRequest[] = [];

afterEach(async () => {
  await stopStub();
  requests.length = 0;
  served = true;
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

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = req.url ?? "";
  const body = await readBody(req);
  requests.push({ method: req.method ?? "", url, body });
  if (!served) {
    sendJson(res, 503, { error: "down" });
    return;
  }
  if (req.method === "GET" && url === "/api/tags") {
    sendJson(res, 200, {
      models: [
        {
          name: "qwen2.5-coder:latest",
          digest: `sha256:${"b".repeat(64)}`,
          size: 111,
          details: {
            format: "gguf",
            family: "qwen2",
            parameter_size: "7B",
            quantization_level: "Q4_K_M",
          },
        },
        {
          name: "nomic-embed-text:latest",
          digest: `sha256:${"c".repeat(64)}`,
          size: 222,
          details: { format: "gguf", family: "nomic_bert" },
        },
      ],
    });
    return;
  }
  if (req.method === "GET" && url === "/api/ps") {
    sendJson(res, 200, { models: [{ name: "qwen2.5-coder:latest" }] });
    return;
  }
  if (req.method === "GET" && url === "/api/version") {
    sendJson(res, 200, { version: "0.9.1" });
    return;
  }
  if (req.method === "POST" && url === "/api/pull") {
    res.writeHead(200, { "content-type": "application/x-ndjson", connection: "close" });
    res.end(
      [
        JSON.stringify({ status: "pulling manifest" }),
        JSON.stringify({ status: "downloading", total: 100, completed: 50 }),
        JSON.stringify({ status: "downloading", total: 100, completed: 100 }),
        JSON.stringify({ status: "success" }),
        "",
      ].join("\n"),
    );
    return;
  }
  if (req.method === "POST" && url === "/api/show") {
    sendJson(res, 200, {
      details: { format: "gguf", family: "qwen2", quantization_level: "Q8_0" },
    });
    return;
  }
  if (req.method === "POST" && url === "/api/generate") {
    sendJson(res, 200, { response: "" });
    return;
  }
  if (req.method === "POST" && url === "/api/delete") {
    sendJson(res, 200, {});
    return;
  }
  sendJson(res, 404, { error: "not found" });
}

function fakeChild(): { child: OwnedChild; stops: () => number } {
  let stops = 0;
  const child: OwnedChild = {
    pid: 4242,
    async stop() {
      stops += 1;
    },
    onExit() {
      // The fake child exits only when stop() is called by the adapter under test.
    },
  };
  return { child, stops: () => stops };
}

describe("ollama adapter", () => {
  test("list maps tags and marks running models loaded via /api/ps", async () => {
    const base = await startStub();
    const adapter = createOllamaAdapter({ endpoints: { ollama: base } });
    const models = await adapter.list();
    expect(models).toHaveLength(2);
    expect(models[0]?.modelId).toBe("qwen2.5-coder:latest");
    expect(models[0]?.digest).toBe("b".repeat(64));
    expect(models[0]?.sizeBytes).toBe(111);
    expect(models[0]?.format).toBe("gguf");
    expect(models[0]?.quantVariant).toBe("Q4_K_M");
    expect(models[0]?.capabilities).toEqual(["chat"]);
    expect(models[0]?.state).toBe("loaded");
    expect(models[1]?.capabilities).toEqual(["embeddings"]);
    expect(models[1]?.state).toBe("unloaded");
  });

  test("pull streams NDJSON progress and appends a separate variant tag", async () => {
    const base = await startStub();
    const adapter = createOllamaAdapter({ endpoints: { ollama: base } });
    const progress: OperationProgress[] = [];
    const model = await adapter.pull({
      reference: "qwen2.5-coder",
      variant: "Q4_K_M",
      onProgress: (entry) => progress.push(entry),
    });
    expect(model.modelId).toBe("qwen2.5-coder:Q4_K_M");
    expect(model.format).toBe("gguf");
    const percents = progress
      .map((entry) => entry.progressPercent)
      .filter((value) => value !== undefined);
    expect(percents).toContain(50);
    expect(percents).toContain(100);
    expect(progress[progress.length - 1]?.state).toBe("succeeded");
    const pull = requests.find((entry) => entry.url === "/api/pull");
    expect(JSON.parse(pull?.body ?? "{}") as unknown).toEqual({
      name: "qwen2.5-coder:Q4_K_M",
      stream: true,
    });
  });

  test("unload sends keep_alive 0 through the generate endpoint", async () => {
    const base = await startStub();
    const adapter = createOllamaAdapter({ endpoints: { ollama: base } });
    const model = await adapter.unload("qwen2.5-coder:latest");
    expect(model.state).toBe("unloaded");
    const generate = requests.find((entry) => entry.url === "/api/generate");
    const parsed = JSON.parse(generate?.body ?? "{}") as Record<string, unknown>;
    expect(parsed.keep_alive).toBe(0);
    expect(parsed.model).toBe("qwen2.5-coder:latest");
    expect(parsed.stream).toBe(false);
  });

  test("remove posts to the delete endpoint", async () => {
    const base = await startStub();
    const adapter = createOllamaAdapter({ endpoints: { ollama: base } });
    await adapter.remove("qwen2.5-coder:latest");
    const deletion = requests.find((entry) => entry.url === "/api/delete");
    expect(deletion?.method).toBe("POST");
    expect(JSON.parse(deletion?.body ?? "{}") as unknown).toEqual({
      name: "qwen2.5-coder:latest",
    });
  });

  test("start spawns ollama serve only when health fails, then serves", async () => {
    served = false;
    const base = await startStub();
    const spawns: Array<{ file: string; args: string[] }> = [];
    const { child, stops } = fakeChild();
    const adapter = createOllamaAdapter({
      endpoints: { ollama: base },
      which: () => "/fake/ollama",
      spawnOwned: (file, args) => {
        spawns.push({ file, args });
        served = true;
        return child;
      },
    });
    const result = await adapter.start(undefined);
    expect(result).toBeNull();
    expect(spawns).toEqual([{ file: "/fake/ollama", args: ["serve"] }]);
    await adapter.stop(undefined);
    expect(stops()).toBe(1);
    let code: string | undefined;
    try {
      await adapter.stop(undefined);
    } catch (error) {
      if (error instanceof LocalAiError) code = error.code;
    }
    expect(code).toBe("LOCAL_AI_UNSUPPORTED");
  });

  test("start is a no-op when the service already answers", async () => {
    const base = await startStub();
    const spawns: string[] = [];
    const adapter = createOllamaAdapter({
      endpoints: { ollama: base },
      which: () => "/fake/ollama",
      spawnOwned: (file) => {
        spawns.push(file);
        return fakeChild().child;
      },
    });
    expect(await adapter.start(undefined)).toBeNull();
    expect(spawns).toEqual([]);
  });

  test("detect falls back to the binary with its --version output", async () => {
    served = false;
    const base = await startStub();
    const adapter = createOllamaAdapter({
      endpoints: { ollama: base },
      which: () => "/fake/ollama",
      process: {
        async run() {
          return { stdout: "ollama version is 0.9.2\n", stderr: "", exitCode: 0 };
        },
      },
    });
    const detection = await adapter.detect();
    expect(detection.available).toBe(true);
    expect(detection.version).toBe("0.9.2");
    expect(detection.reason).toBeUndefined();
  });
});

describe("ollama install", () => {
  test("a present binary needs no download", async () => {
    let fetchCalls = 0;
    const adapter = createOllamaAdapter({
      which: (name) => (name.includes("ollama") ? "/usr/bin/ollama" : null),
      fetch: (async () => {
        fetchCalls += 1;
        throw new Error("must not be called");
      }) as unknown as typeof fetch,
      process: { run: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
    });
    await expect(adapter.install?.({})).resolves.toEqual({ status: "installed" });
    expect(fetchCalls).toBe(0);
  });

  test("a missing binary is fetched as the user-space tarball into the state directory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "radium-ollama-install-"));
    let installed = false;
    const fetchedUrls: string[] = [];
    const tarCalls: string[][] = [];
    try {
      const adapter = createOllamaAdapter({
        stateDirectory: dir,
        which: (name) => {
          if (name.includes("ollama") && installed) return join(dir, "ollama", "bin", "ollama");
          if (name === "tar") return "/bin/tar";
          return null;
        },
        fetch: (async (input: unknown) => {
          fetchedUrls.push(String(input));
          return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
        }) as unknown as typeof fetch,
        process: {
          run: async (_file: string, args: string[]) => {
            tarCalls.push(args);
            installed = true;
            return { stdout: "", stderr: "", exitCode: 0 };
          },
        },
      });
      await expect(adapter.install?.({})).resolves.toEqual({ status: "installed" });
      expect(fetchedUrls).toHaveLength(1);
      expect(fetchedUrls[0]).toContain("ollama.com/download/ollama-linux-");
      expect(tarCalls).toHaveLength(1);
      expect(tarCalls[0]?.[0]).toBe("-xzf");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("docker mode loads through a Radium-managed container (ROCm image on AMD)", async () => {
    const base = await startStub();
    served = false;
    try {
      const stub = createStubDocker();
      // The container launch brings the stub API up, like a real `ollama serve` would.
      stub.on(stubDockerCommand("run"), () => {
        served = true;
        return { stdout: "container-id\n", stderr: "", exitCode: 0 };
      });
      const adapter = createOllamaAdapter({
        endpoints: { ollama: base },
        process: stub.process,
        which: stub.which,
        hardware: async () => ({
          devices: [{ index: 0, vendor: "AMD", vramTotalBytes: 24_000 }],
        }),
      });
      const info = await adapter.load("qwen2.5-coder:latest", {
        profile: { engine: "ollama", runMode: "docker" },
      });
      expect(info.state).toBe("loaded");
      const run = stub.calls.find((call) => call.args[0] === "run");
      expect(run?.args).toContain("--name");
      expect(run?.args).toContain("radium-ollama");
      expect(run?.args).toContain("radium-ollama:/root/.ollama");
      expect(run?.args).toContain("ollama/ollama:rocm");
      // The generic GPU request is rewritten to AMD device passthrough by the shared runner.
      expect(run?.args).toContain("--device=/dev/kfd");
      expect(run?.args).not.toContain("--gpus=all");
    } finally {
      served = true;
      await stopStub();
    }
  });

  test("docker mode install pulls the official image; detection needs the image actually pulled", async () => {
    const base = await startStub();
    served = false;
    try {
      const stub = createStubDocker();
      const adapter = createOllamaAdapter({
        endpoints: { ollama: base },
        process: stub.process,
        which: stub.which,
      });
      const detection = await adapter.detect();
      expect(detection.available).toBe(false);
      expect(detection.reason).toBe("docker-stopped");
      await adapter.install?.({ runMode: "docker" });
      const pull = stub.calls.find((call) => call.args[0] === "pull");
      expect(pull?.args).toEqual(["pull", "ollama/ollama"]);
    } finally {
      served = true;
      await stopStub();
    }
  });

  test("docker present but image not pulled and no container reports not-installed", async () => {
    const base = await startStub();
    served = false;
    try {
      const stub = createStubDocker();
      stub.on(stubDockerCommand("image"), {
        stdout: "",
        stderr: "No such image: ollama/ollama",
        exitCode: 1,
      });
      const adapter = createOllamaAdapter({
        endpoints: { ollama: base },
        process: stub.process,
        which: stub.which,
      });
      const detection = await adapter.detect();
      expect(detection.available).toBe(false);
      expect(detection.reason).toBe("not-installed");
    } finally {
      served = true;
      await stopStub();
    }
  });

  test("a missing binary without tar is unsupported instructions, not a guessed download", async () => {
    const adapter = createOllamaAdapter({
      which: () => null,
      fetch: (async () => new Response("", { status: 200 })) as unknown as typeof fetch,
      process: { run: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
    });
    const failure = await adapter.install?.({}).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(LocalAiError);
    expect((failure as LocalAiError).code).toBe("LOCAL_AI_UNSUPPORTED");
  });
});
