import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CustomImageDeclaration, LocalAiDeps } from "../types.js";
import { createCustomImageAdapter, parseCustomImageDeclarations } from "./custom.js";
import { createStubDocker, stubDockerCommand, type StubDocker } from "./stub-docker.js";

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
