import { basename } from "node:path";

import { resolveDeps } from "../defaults.js";
import { LocalAiError, type LocalAiErrorCode } from "../errors.js";
import type {
  CapabilityKind,
  EngineAdapter,
  EngineDetection,
  EngineProfile,
  LocalAiDeps,
  ModelInfo,
  ModelState,
  StoreRootInfo,
} from "../types.js";
import {
  appendBoundedLines,
  arrayOf,
  bareDigest,
  boundedTail,
  fetchJson,
  fetchOk,
  isLoopbackUrl,
  normalizeBaseUrl,
  numberOf,
  recordOf,
  stringOf,
  type FetchFunction,
  type JsonResponse,
} from "./http.js";

/*
 * Docker Model Runner adapter (task 1.2): the native management surface (`/models`,
 * `/models/create`, load/unload) on 127.0.0.1:12434 by default, plus the OpenAI-compatible
 * `/engines/v1` descriptor. DMR's API is unauthenticated, so a non-loopback base is refused
 * (no request is made) unless a profile explicitly opted in. Adapters are stateless per call:
 * a failed pull or remove never touches other models, and DMR owns the service lifecycle, so
 * engine-level start/stop have nothing to do here (model-level start/stop map to load/unload).
 */

const ENGINE_ID = "docker-model-runner" as const;
const DEFAULT_BASE_URL = "http://127.0.0.1:12434";

/** DMR model capabilities as the engine declares them; undeclared stays unknown, never invented. */
function dmrCapabilities(record: Record<string, unknown>): {
  capabilities: CapabilityKind[];
  known: boolean;
} {
  const capabilities: CapabilityKind[] = [];
  const declared = [...arrayOf(record.capabilities), record.capability];
  for (const token of declared) {
    const text = stringOf(token)?.toLowerCase();
    if (text === undefined) continue;
    if (text.includes("chat") && !capabilities.includes("chat")) capabilities.push("chat");
    if (text.includes("embed") && !capabilities.includes("embeddings")) {
      capabilities.push("embeddings");
    }
  }
  let known = declared.some((token) => stringOf(token) !== undefined);
  if (record.chat === true) {
    if (!capabilities.includes("chat")) capabilities.push("chat");
    known = true;
  }
  return { capabilities, known };
}

/** DMR residency as the engine reports it; anything unrecognized reads as unloaded. */
function dmrState(record: Record<string, unknown>): ModelState {
  const rawState = (stringOf(record.state) ?? stringOf(record.status))?.toLowerCase();
  if (record.loaded === true || rawState === "loaded" || rawState === "running") {
    return "loaded";
  }
  if (rawState === "pulling" || rawState === "downloading" || rawState === "creating") {
    return "pulling";
  }
  if (rawState === "failed" || rawState === "error") return "failed";
  return "unloaded";
}

/** Map one native DMR model entry onto the harmonized shape. */
function mapDmrModel(entry: unknown): ModelInfo | null {
  const record = recordOf(entry);
  if (record === null) {
    const id = stringOf(entry);
    if (id === undefined) return null;
    return {
      engine: ENGINE_ID,
      modelId: id,
      capabilities: [],
      capabilitiesKnown: false,
      state: "unloaded",
    };
  }
  const modelId =
    stringOf(record.name) ?? stringOf(record.Name) ?? stringOf(record.id) ?? stringOf(record.model);
  if (modelId === undefined) return null;

  const declared = dmrCapabilities(record);
  const info: ModelInfo = {
    engine: ENGINE_ID,
    modelId,
    capabilities: declared.capabilities,
    capabilitiesKnown: declared.known,
    state: dmrState(record),
  };
  const name = stringOf(record.name);
  if (name !== undefined && name !== modelId) info.name = name;
  const digest = bareDigest(stringOf(record.digest) ?? stringOf(record.Digest));
  if (digest !== undefined) info.digest = digest;
  const sizeBytes = numberOf(record.size) ?? numberOf(record.sizeBytes) ?? numberOf(record.Size);
  if (sizeBytes !== undefined) info.sizeBytes = sizeBytes;
  const format = stringOf(record.format);
  if (format !== undefined) info.format = format;
  const architecture = stringOf(record.architecture) ?? stringOf(record.arch);
  if (architecture !== undefined) info.architecture = architecture;
  return info;
}

/** A `/df` payload's byte total when it carries one in any of the usual field spellings. */
function dfBytesUsed(value: unknown): number | undefined {
  if (Array.isArray(value)) {
    let total = 0;
    let found = false;
    for (const entry of value) {
      const record = recordOf(entry);
      const size = record === null ? undefined : (numberOf(record.size) ?? numberOf(record.bytes));
      if (size !== undefined) {
        total += size;
        found = true;
      }
    }
    return found ? total : undefined;
  }
  const record = recordOf(value);
  if (record === null) return undefined;
  const nested = recordOf(record.df);
  const source = nested ?? record;
  return (
    numberOf(source.bytesUsed) ??
    numberOf(source.totalBytes) ??
    numberOf(source.usedBytes) ??
    numberOf(source.sizeBytes) ??
    numberOf(source.totalSize) ??
    numberOf(source.used) ??
    numberOf(source.size) ??
    numberOf(source.bytes)
  );
}

/** Create the Docker Model Runner adapter; all host access goes through the injected deps. */
export function createDmrAdapter(deps: LocalAiDeps): EngineAdapter {
  const resolved = resolveDeps(deps);
  const fetchFn: FetchFunction = resolved.fetch;
  const base = normalizeBaseUrl(resolved.endpoints?.[ENGINE_ID] ?? DEFAULT_BASE_URL);
  const loopback = isLoopbackUrl(base);
  // Process output excerpts (local imports) kept bounded; owned daemon output is never captured.
  const logLines: string[] = [];

  function assertLoopback(profile?: EngineProfile): void {
    if (loopback) return;
    if (profile?.engine === ENGINE_ID && profile.nonLoopbackOptIn === true) return;
    throw new LocalAiError("LOCAL_AI_ENGINE_UNAVAILABLE");
  }

  function send(path: string, init?: RequestInit): Promise<JsonResponse> {
    return fetchJson(fetchFn, `${base}${path}`, init);
  }

  async function requestOrThrow(
    path: string,
    init: RequestInit | undefined,
    code: LocalAiErrorCode,
  ): Promise<unknown> {
    const response = await send(path, init);
    if (response.ok) return response.value;
    throw new LocalAiError(response.status === 0 ? "LOCAL_AI_ENGINE_UNAVAILABLE" : code);
  }

  function fallbackModel(modelId: string, state: ModelState): ModelInfo {
    return { engine: ENGINE_ID, modelId, capabilities: [], capabilitiesKnown: false, state };
  }

  function modelPath(modelId: string): string {
    return modelId
      .split("/")
      .filter((segment) => segment.length > 0)
      .map((segment) => encodeURIComponent(segment))
      .join("/");
  }

  function availableDetection(value: unknown): EngineDetection {
    const record = recordOf(value);
    const version =
      record === null ? undefined : (stringOf(record.version) ?? stringOf(record.Version));
    const detection: EngineDetection = {
      engine: ENGINE_ID,
      available: true,
      unloadSupport: "native",
      endpoint: { url: `${base}/engines/v1`, kind: "openai-compatible" },
    };
    if (version !== undefined) detection.version = version;
    return detection;
  }

  async function detect(signal?: AbortSignal): Promise<EngineDetection> {
    if (!loopback) {
      return {
        engine: ENGINE_ID,
        available: false,
        reason: "non-loopback-refused",
        unloadSupport: "native",
      };
    }
    const primary = await send("/engines/v1/models", { signal });
    if (primary.ok) return availableDetection(primary.value);
    const fallback = await send("/models", { signal });
    if (fallback.ok) return availableDetection(fallback.value);
    return {
      engine: ENGINE_ID,
      available: false,
      reason: "service-unreachable",
      unloadSupport: "native",
    };
  }

  async function list(signal?: AbortSignal): Promise<ModelInfo[]> {
    assertLoopback();
    const value = await requestOrThrow("/models", { signal }, "LOCAL_AI_FAILED");
    const record = recordOf(value);
    let entries = Array.isArray(value) ? value : arrayOf(record?.models);
    if (entries.length === 0 && record !== null) entries = arrayOf(record.data);
    const models: ModelInfo[] = [];
    for (const entry of entries) {
      const model = mapDmrModel(entry);
      if (model !== null) models.push(model);
    }
    return models;
  }

  async function inspect(modelId: string, signal?: AbortSignal): Promise<ModelInfo | null> {
    assertLoopback();
    const response = await send(`/models/${modelPath(modelId)}`, { signal });
    if (!response.ok) return null;
    return mapDmrModel(response.value) ?? fallbackModel(modelId, "unloaded");
  }

  async function loadOrUnload(
    modelId: string,
    loaded: boolean,
    options?: { profile?: EngineProfile; signal?: AbortSignal },
  ): Promise<ModelInfo> {
    assertLoopback(options?.profile);
    const suffix = loaded ? "/load" : "/unload";
    await requestOrThrow(
      `/models/${modelPath(modelId)}${suffix}`,
      { method: "POST", signal: options?.signal },
      "LOCAL_AI_FAILED",
    );
    const info =
      (await inspect(modelId, options?.signal).catch(() => null)) ??
      fallbackModel(modelId, loaded ? "loaded" : "unloaded");
    // The native endpoint succeeded, so residency now matches the operation just performed.
    info.state = loaded ? "loaded" : "unloaded";
    return info;
  }

  return {
    id: ENGINE_ID,

    detect,

    capabilityMatrix() {
      return { engine: ENGINE_ID, formats: ["gguf", "safetensors"], unloadSupport: "native" };
    },

    list,

    inspect,

    async pull(request) {
      assertLoopback();
      request.onProgress?.({ state: "running" });
      try {
        const body: Record<string, unknown> = { from: request.reference };
        if (request.variant !== undefined) body.variant = request.variant;
        const response = await send("/models/create", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: request.signal,
        });
        if (!response.ok) throw new LocalAiError("LOCAL_AI_DOWNLOAD_FAILED");
      } catch (error) {
        request.onProgress?.({ state: "failed" });
        throw error instanceof LocalAiError ? error : new LocalAiError("LOCAL_AI_DOWNLOAD_FAILED");
      }
      let model = await inspect(request.reference, request.signal).catch(() => null);
      if (model === null) {
        const listed = await list(request.signal).catch(() => []);
        model =
          listed.find((entry) => entry.modelId === request.reference) ??
          fallbackModel(request.reference, "unloaded");
      }
      request.onProgress?.({ state: "succeeded" });
      return model;
    },

    async remove(modelId, options) {
      assertLoopback(options?.profile);
      await requestOrThrow(
        `/models/${modelPath(modelId)}`,
        { method: "DELETE", signal: options?.signal },
        "LOCAL_AI_FAILED",
      );
    },

    load(modelId, options) {
      return loadOrUnload(modelId, true, options);
    },

    unload(modelId, options) {
      return loadOrUnload(modelId, false, options);
    },

    async start(modelId, options) {
      if (modelId === undefined) return null;
      return loadOrUnload(modelId, true, options);
    },

    async stop(modelId, options) {
      if (modelId === undefined) return null;
      return loadOrUnload(modelId, false, options);
    },

    async health(signal) {
      if (!loopback) return false;
      return fetchOk(fetchFn, `${base}/engines/v1/models`, signal);
    },

    async tailLog(lines) {
      return boundedTail(logLines, lines ?? 200);
    },

    async storeRoot(signal) {
      const info: StoreRootInfo = { engine: ENGINE_ID, relocatable: false };
      if (!loopback) return info;
      const response = await send("/df", { signal });
      if (response.ok) {
        const bytesUsed = dfBytesUsed(response.value);
        if (bytesUsed !== undefined) info.bytesUsed = bytesUsed;
      }
      return info;
    },

    async importLocal(request) {
      assertLoopback();
      let args: string[];
      let sourceName: string | undefined;
      if (request.sourceFile !== undefined) {
        args = ["model", "package", "--gguf", request.sourceFile];
        sourceName = basename(request.sourceFile);
      } else if (request.sourceDir !== undefined) {
        args = ["model", "package", "--safetensors-dir", request.sourceDir];
        sourceName = basename(request.sourceDir);
      } else {
        throw new LocalAiError("LOCAL_AI_UNSUPPORTED");
      }
      const dockerBinary = resolved.dockerBinary ?? "docker";
      const dockerFile = resolved.which(dockerBinary);
      if (dockerFile === null) throw new LocalAiError("LOCAL_AI_ENGINE_UNAVAILABLE");
      let result: { stdout: string; stderr: string; exitCode: number };
      try {
        result = await resolved.process.run(dockerFile, args, { signal: request.signal });
      } catch {
        throw new LocalAiError("LOCAL_AI_ENGINE_UNAVAILABLE");
      }
      appendBoundedLines(logLines, result.stdout);
      appendBoundedLines(logLines, result.stderr);
      if (result.exitCode !== 0) throw new LocalAiError("LOCAL_AI_FAILED");
      const modelId = request.modelId ?? sourceName;
      return (
        (await inspect(modelId, request.signal).catch(() => null)) ??
        fallbackModel(modelId, "unloaded")
      );
    },

    async close() {
      // DMR owns no child processes here and the adapter keeps no per-call state to release.
    },
  };
}
