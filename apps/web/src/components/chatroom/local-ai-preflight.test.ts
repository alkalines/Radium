import { describe, expect, test } from "bun:test";
import type {
  LocalAiModelReport,
  LocalAiPreflight,
  LocalAiResolution,
} from "contracts/local-ai/contract";

import {
  authorForUpstream,
  effectiveContextFor,
  endpointIsLoopback,
  engineStatus,
  formatBytes,
  formatContextLength,
  isRegisterable,
  latestPreflight,
  latestResolution,
  modelSlugFor,
  modelStatus,
  operationStatus,
  preflightNeedsPullAnyway,
  providerSlugFor,
  slugifyModelId,
  sufficiencyLabel,
} from "./local-ai-preflight";

describe("formatBytes", () => {
  test("labels unknown sizes instead of inventing a number", () => {
    expect(formatBytes(undefined)).toBe("Unknown size");
    expect(formatBytes(null)).toBe("Unknown size");
    expect(formatBytes(Number.NaN)).toBe("Unknown size");
    expect(formatBytes(-1)).toBe("Unknown size");
  });
  test("formats exact bytes and one-decimal units", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1023)).toBe("1023 B");
    expect(formatBytes(1024)).toBe("1.0 KiB");
    expect(formatBytes(1536)).toBe("1.5 KiB");
    expect(formatBytes(1_073_741_824)).toBe("1.0 GiB");
    expect(formatBytes(12_884_901_888)).toBe("12.0 GiB");
  });
});

describe("formatContextLength", () => {
  test("groups tokens and labels unknowns", () => {
    expect(formatContextLength(8192)).toBe("8,192 tokens");
    expect(formatContextLength(undefined)).toBe("unknown context");
    expect(formatContextLength(null)).toBe("unknown context");
  });
});

describe("slug recipes", () => {
  test("slugifies upstream ids deterministically, variants included", () => {
    expect(slugifyModelId("Qwen/Qwen2.5-Coder:Q4_K_M")).toBe("qwen-qwen2-5-coder-q4-k-m");
    expect(slugifyModelId("  Weird__Name!! ")).toBe("weird-name");
    expect(slugifyModelId("ai/llama3.2")).toBe("ai-llama3-2");
    expect(slugifyModelId("!!!")).toBe("model");
    expect(slugifyModelId("")).toBe("model");
  });
  test("modelSlugFor prefers the upstream id over the display name", () => {
    expect(modelSlugFor("owner/repo:Q8_0", "Pretty Name")).toBe("owner-repo-q8-0");
    expect(modelSlugFor("", "Pretty Name")).toBe("pretty-name");
  });
  test("providerSlugFor scopes the slug to one Worker and engine", () => {
    expect(providerSlugFor("ollama", "550e8400-e29b-41d4-a716-446655440000")).toBe(
      "local-ollama-550e8400",
    );
    expect(providerSlugFor("docker-model-runner", "abc")).toBe("local-docker-model-runner-abc");
  });
  test("authors follow the upstream owner segment", () => {
    expect(authorForUpstream("Qwen/Qwen2.5-7B", "ollama")).toEqual({
      name: "Qwen",
      slug: "qwen",
    });
    expect(authorForUpstream("llama3.2", "ollama")).toEqual({ name: "Ollama", slug: "local-ai" });
  });
});

describe("sufficiency labels", () => {
  test("every enum has its plain label", () => {
    expect(sufficiencyLabel("fits_gpu")).toBe("Fits GPU");
    expect(sufficiencyLabel("fits_with_offload")).toBe("Fits with RAM offload");
    expect(sufficiencyLabel("insufficient_memory")).toBe("Not enough memory");
    expect(sufficiencyLabel("insufficient_disk")).toBe("Not enough disk");
    expect(sufficiencyLabel("engine_missing")).toBe("Engine missing");
    expect(sufficiencyLabel("unsupported_format")).toBe("Unsupported format");
    expect(sufficiencyLabel("unknown")).toBe("Unknown hardware");
  });
  test("only hard insufficiencies need pull-anyway confirmation", () => {
    const verdict = (sufficiency: LocalAiPreflight["sufficiency"]) =>
      ({
        reference: "hf.co/owner/repo",
        servingEngines: [],
        footprintKnown: false,
        hardwareKnown: true,
        sufficiency,
        evidence: [],
      }) satisfies LocalAiPreflight;
    expect(preflightNeedsPullAnyway(verdict("insufficient_memory"))).toBe(true);
    expect(preflightNeedsPullAnyway(verdict("insufficient_disk"))).toBe(true);
    expect(preflightNeedsPullAnyway(verdict("engine_missing"))).toBe(true);
    expect(preflightNeedsPullAnyway(verdict("unsupported_format"))).toBe(true);
    expect(preflightNeedsPullAnyway(verdict("fits_gpu"))).toBe(false);
    expect(preflightNeedsPullAnyway(verdict("fits_with_offload"))).toBe(false);
    expect(preflightNeedsPullAnyway(verdict("unknown"))).toBe(false);
  });
});

describe("status mapping", () => {
  test("models map loaded/pulling/failed/unknown honestly", () => {
    expect(modelStatus("loaded")).toEqual({ state: "succeeded", label: "Loaded" });
    expect(modelStatus("pulling")).toEqual({ state: "executing", label: "Pulling" });
    expect(modelStatus("starting")).toEqual({ state: "executing", label: "Starting" });
    expect(modelStatus("failed")).toEqual({ state: "failed", label: "Failed" });
    expect(modelStatus("unloaded")).toEqual({ state: "idle", label: "Unloaded" });
    expect(modelStatus("stopped")).toEqual({ state: "idle", label: "Stopped" });
    expect(modelStatus("unknown")).toEqual({ state: "idle", label: "Unknown" });
  });
  test("engines read available ready and unavailable idle", () => {
    expect(engineStatus(true)).toEqual({ state: "succeeded", label: "Available" });
    expect(engineStatus(false)).toEqual({ state: "idle", label: "Unavailable" });
  });
  test("operations keep pull progress executable and terminals still", () => {
    expect(operationStatus({ clientId: "c1", kind: "pull", state: "running" })).toEqual({
      state: "executing",
      label: "Pulling",
    });
    expect(operationStatus({ clientId: "c2", kind: "load", state: "running" })).toEqual({
      state: "executing",
      label: "Running",
    });
    expect(operationStatus({ clientId: "c3", kind: "pull", state: "pending" })).toEqual({
      state: "queued",
      label: "Queued",
    });
    expect(operationStatus({ clientId: "c4", kind: "pull", state: "succeeded" })).toEqual({
      state: "succeeded",
      label: "Done",
    });
    expect(operationStatus({ clientId: "c5", kind: "pull", state: "failed" })).toEqual({
      state: "failed",
      label: "Failed",
    });
  });
});

describe("endpoint and registration helpers", () => {
  test("loopback detection accepts loopback hosts only", () => {
    expect(endpointIsLoopback("http://127.0.0.1:11434/v1")).toBe(true);
    expect(endpointIsLoopback("http://localhost:8080")).toBe(true);
    expect(endpointIsLoopback("http://0.0.0.0:8080")).toBe(false);
    expect(endpointIsLoopback("http://192.168.1.20:8080")).toBe(false);
    expect(endpointIsLoopback("not a url")).toBe(false);
  });
  test("only chat models on openai-compatible endpoints register", () => {
    const model = {
      engine: "ollama",
      modelId: "llama3.2",
      capabilities: ["chat"],
      capabilitiesKnown: true,
      state: "loaded",
      endpoint: { url: "http://127.0.0.1:11434/v1", kind: "openai-compatible" },
    } satisfies LocalAiModelReport;
    expect(isRegisterable(model)).toBe(true);
    expect(isRegisterable({ ...model, capabilities: ["ocr"] })).toBe(false);
    expect(isRegisterable({ ...model, endpoint: undefined })).toBe(false);
    expect(
      isRegisterable(
        { ...model, endpoint: undefined },
        {
          engine: "ollama",
          available: true,
          endpoint: { url: "http://127.0.0.1:11434/v1", kind: "openai-compatible" },
        },
      ),
    ).toBe(true);
    expect(
      isRegisterable(
        {
          ...model,
          endpoint: { url: "http://127.0.0.1:9000", kind: "custom" },
        },
        {
          engine: "ollama",
          available: true,
          endpoint: { url: "http://127.0.0.1:11434/v1", kind: "openai-compatible" },
        },
      ),
    ).toBe(false);
  });
  test("effective context prefers endpoint, then model, then trained maximum", () => {
    const model = {
      engine: "ollama",
      modelId: "llama3.2",
      capabilities: ["chat"],
      capabilitiesKnown: true,
      state: "loaded",
      contextLength: 8192,
      trainedMaxContext: 131072,
    } satisfies LocalAiModelReport;
    expect(
      effectiveContextFor(model, {
        url: "http://127.0.0.1:11434/v1",
        kind: "openai-compatible",
        contextLength: 4096,
      }),
    ).toBe(4096);
    expect(effectiveContextFor(model)).toBe(8192);
    expect(effectiveContextFor({ ...model, contextLength: undefined })).toBe(131072);
    expect(
      effectiveContextFor({ ...model, contextLength: undefined, trainedMaxContext: undefined }),
    ).toBe(0);
  });
});

describe("matching reported results to commands", () => {
  const resolution = (clientId: string, reference: string): LocalAiResolution => ({
    clientId,
    reference,
    source: "huggingface",
    gated: "public",
    variants: [],
  });
  test("clientId echoes win, then latest reference wins", () => {
    const entries = [resolution("a", "hf.co/o/r"), resolution("b", "hf.co/o/r")];
    expect(latestResolution(entries, "a", "hf.co/o/r")?.clientId).toBe("a");
    expect(latestResolution(entries, "missing", "hf.co/o/r")?.clientId).toBe("b");
    expect(latestResolution(entries, null, "hf.co/other/repo")).toBeNull();
    expect(latestResolution(entries, null, "  ")).toBeNull();
  });
  test("preflights must match the requested context", () => {
    const preflight = (contextLength: number): LocalAiPreflight => ({
      reference: "hf.co/o/r",
      contextLength,
      servingEngines: [],
      footprintKnown: false,
      hardwareKnown: true,
      sufficiency: "fits_gpu",
      evidence: [],
    });
    const entries = [preflight(8192), preflight(131072)];
    expect(
      latestPreflight(entries, { clientId: null, reference: "hf.co/o/r" })?.contextLength,
    ).toBe(131072);
    expect(
      latestPreflight(entries, { clientId: null, reference: "hf.co/o/r", contextLength: 8192 })
        ?.contextLength,
    ).toBe(8192);
    expect(
      latestPreflight(entries, { clientId: null, reference: "hf.co/o/r", contextLength: 4096 }),
    ).toBeNull();
  });
});
