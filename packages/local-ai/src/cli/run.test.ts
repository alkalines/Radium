import { afterEach, describe, expect, spyOn, test } from "bun:test";

import type { PreflightVerdict } from "../preflight.js";
import type { EngineDetection, EngineId, ModelInfo, ResolvedReference } from "../types.js";
import { runCli, type CliManager } from "./run.js";

const model: ModelInfo = {
  engine: "custom-image",
  modelId: "unlimited-ocr",
  capabilities: ["ocr"],
  capabilitiesKnown: true,
  state: "loaded",
};

/** Records calls instead of touching engines; outputs are fixed shapes the CLI prints verbatim. */
class FakeCliManager implements CliManager {
  installed: { engine: EngineId; req: unknown }[] = [];
  uninstalled: { engine: EngineId; req: unknown }[] = [];
  started: { engine: EngineId; modelId?: string; opts?: unknown }[] = [];
  closed = false;
  snapshotCalls = 0;

  async snapshot() {
    this.snapshotCalls += 1;
    return {
      engines: [
        { engine: "custom-image" as const, available: true, unloadSupport: "stop-mapped" as const },
      ],
      models: [model],
      presets: [],
      catalogue: [],
      operations: [],
      actions: [],
      resolutions: [],
      preflights: [],
    };
  }
  async detectAll(): Promise<EngineDetection[]> {
    return [{ engine: "custom-image", available: true, unloadSupport: "stop-mapped" }];
  }
  async listModels(): Promise<ModelInfo[]> {
    return [model];
  }
  async install(engine: EngineId, req: { image?: string; modelId?: string }) {
    this.installed.push({ engine, req });
    return { status: "installed" as const };
  }
  async uninstall(engine: EngineId, req: { image?: string; modelId?: string }) {
    this.uninstalled.push({ engine, req });
    return { status: "uninstalled" as const };
  }
  async resolveReference(reference: string): Promise<ResolvedReference> {
    return {
      reference,
      source: "huggingface",
      gated: "public",
      trainedMaxContext: 32768,
      variants: [{ id: "main", format: "safetensors", sizeBytes: 100 }],
    };
  }
  async preflight(): Promise<PreflightVerdict> {
    return {
      reference: "baidu/Unlimited-OCR",
      servingEngines: [],
      footprintKnown: false,
      sufficiency: "unknown",
      hardwareKnown: false,
      evidence: [],
    };
  }
  async pull(): Promise<ModelInfo> {
    return model;
  }
  async start(engine: EngineId, modelId?: string, opts?: unknown): Promise<ModelInfo | null> {
    this.started.push({ engine, modelId, opts });
    return model;
  }
  async stop(): Promise<ModelInfo | null> {
    return null;
  }
  async remove(): Promise<void> {}
  async close(): Promise<void> {
    this.closed = true;
  }
}

let logSpy: { mockRestore: () => void } | undefined;

afterEach(() => {
  logSpy?.mockRestore();
  logSpy = undefined;
});

/** One captured CLI run: the fake manager it drove and the lines it printed. */
interface CapturedCliRun {
  manager: FakeCliManager;
  output: string[];
}

/** Run the CLI against a fake manager, capturing each printed JSON document. */
async function runCaptured(args: string[]): Promise<CapturedCliRun> {
  const manager = new FakeCliManager();
  const lines: string[] = [];
  logSpy = spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
    lines.push(parts.map(String).join(" "));
  });
  await runCli(args, manager);
  return { manager, output: lines };
}

describe("local-ai CLI", () => {
  test("status prints one fresh snapshot document", async () => {
    const { manager, output } = await runCaptured(["status"]);
    expect(manager.snapshotCalls).toBe(1);
    const parsed = JSON.parse(output.join("\n")) as {
      engines: { engine: string; available: boolean; unloadSupport?: string }[];
      models: { modelId: string }[];
    };
    expect(parsed.engines).toEqual([
      { engine: "custom-image", available: true, unloadSupport: "stop-mapped" },
    ]);
    expect(parsed.models.map((entry) => entry.modelId)).toEqual(["unlimited-ocr"]);
  });

  test("presets lists the Unlimited-OCR recipe with its launch facts", async () => {
    const { manager, output } = await runCaptured(["presets"]);
    const parsed = JSON.parse(output.join("\n")) as { id: string; image: string }[];
    expect(parsed.map((entry) => entry.id)).toContain("unlimited-ocr");
    expect(parsed.find((entry) => entry.id === "unlimited-ocr")?.image).toBe(
      "vllm/vllm-openai:unlimited-ocr",
    );
    // A caller-supplied manager is not owned (and not closed) by the CLI.
    expect(manager.closed).toBe(false);
  });

  test("install forwards engine, image, and preset model to the manager", async () => {
    const { manager, output } = await runCaptured([
      "install",
      "--engine",
      "custom-image",
      "--model",
      "unlimited-ocr",
    ]);
    expect(manager.installed).toEqual([
      { engine: "custom-image", req: { modelId: "unlimited-ocr" } },
    ]);
    expect(JSON.parse(output.join("\n")) as unknown).toEqual({ status: "installed" });
  });

  test("uninstall forwards engine and preset model to the manager (the deletion path)", async () => {
    const { manager, output } = await runCaptured([
      "uninstall",
      "--engine",
      "custom-image",
      "--model",
      "unlimited-ocr",
    ]);
    expect(manager.uninstalled).toEqual([
      { engine: "custom-image", req: { modelId: "unlimited-ocr" } },
    ]);
    expect(JSON.parse(output.join("\n")) as unknown).toEqual({ status: "uninstalled" });
  });

  test("start of a preset passes the model id through without inventing a profile", async () => {
    const { manager } = await runCaptured([
      "start",
      "--engine",
      "custom-image",
      "--model",
      "unlimited-ocr",
    ]);
    expect(manager.started).toEqual([
      { engine: "custom-image", modelId: "unlimited-ocr", opts: {} },
    ]);
  });

  test("start with --mode docker builds the engine profile carrying the mode", async () => {
    const { manager } = await runCaptured([
      "start",
      "--engine",
      "ollama",
      "--model",
      "llama3.1:8b",
      "--mode",
      "docker",
    ]);
    expect(manager.started).toEqual([
      {
        engine: "ollama",
        modelId: "llama3.1:8b",
        opts: { profile: { engine: "ollama", runMode: "docker" } },
      },
    ]);
    const installed = await runCaptured(["install", "--engine", "hipfire", "--mode", "docker"]);
    expect(installed.manager.installed).toEqual([
      { engine: "hipfire", req: { runMode: "docker" } },
    ]);
  });

  test("unknown engine is refused before any manager call", async () => {
    const manager = new FakeCliManager();
    logSpy = spyOn(console, "log").mockImplementation(() => undefined);
    await expect(runCli(["install", "--engine", "nope"], manager)).rejects.toThrow(
      "--engine must name a supported engine",
    );
    expect(manager.installed).toEqual([]);
  });
});
