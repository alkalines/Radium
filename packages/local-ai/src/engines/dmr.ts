import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";

import { resolveDeps } from "../defaults.js";
import { errorDetailFromText, LocalAiError, type LocalAiErrorCode } from "../errors.js";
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
import { dockerPermissionDenied, installDockerWithPrivileges } from "./docker.js";
import {
  appendBoundedLines,
  arrayOf,
  bareDigest,
  boundedTail,
  fetchJson,
  fetchOk,
  httpErrorDetail,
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
 * `/models/create`) on 127.0.0.1:12434 by default, plus the OpenAI-compatible `/engines/v1`
 * descriptor. DMR has no `/models/{tag}/load|unload` routes (that prefix only actions
 * tag/push/repackage): loading is a preload-only inference request (`X-Preload-Only: true`
 * on chat completions, which starts the model's runner without generating) preceded, when
 * the profile carries a context, by `POST /engines/_configure` with that `context-size`;
 * unloading is `POST /engines/unload`, residency is read from `GET /engines/ps`, and the
 * configured context is read back best-effort from `GET /engines/_configure`, and its store
 * root is discovered on this host (`MODELS_PATH`, `~/.docker/models`, or the model-storage
 * volume) so extracted bundles can be located for cross-engine import. DMR's API is
 * unauthenticated, so a non-loopback base is refused (no request is made) unless a profile
 * explicitly opted in. Adapters are stateless per call: a failed pull or remove never
 * touches other models, and DMR owns the service lifecycle, so engine-level start/stop
 * have nothing to do here (model-level start/stop map to load/unload).
 */

const ENGINE_ID = "docker-model-runner" as const;
const DEFAULT_BASE_URL = "http://127.0.0.1:12434";
/** The named volume Docker Engine installs mount the model store into (`/models` in-container). */
const MODELS_VOLUME = "docker-model-runner-models";
const DEFAULT_VOLUME_ROOT = "/var/lib/docker/volumes/docker-model-runner-models/_data";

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
  const format = (
    stringOf(record.format) ??
    stringOf(recordOf(record.config)?.format) ??
    ""
  ).toLowerCase();
  if (format.includes("diffuser") || format.includes("dduf")) {
    if (!capabilities.includes("image-generation")) capabilities.push("image-generation");
    known = true;
  }
  if (!known && (format === "gguf" || format === "safetensors")) {
    // No capability field in the native payload: mirror the Ollama adapter's mapping for the
    // same engine-reported formats — an embed-named model serves embeddings, other LLM-format
    // models serve chat — rather than leaving every DMR model unroutable unknown.
    const fingerprint = [
      stringOf(record.id) ?? "",
      ...arrayOf(record.tags).map((tag) => stringOf(tag) ?? ""),
      stringOf(recordOf(record.config)?.architecture) ?? "",
    ]
      .join(" ")
      .toLowerCase();
    capabilities.push(fingerprint.includes("embed") ? "embeddings" : "chat");
    known = true;
  }
  return { capabilities, known };
}

const humanSizeUnits: Record<string, number> = {
  B: 1,
  KB: 1000,
  MB: 1000 ** 2,
  GB: 1000 ** 3,
  TB: 1000 ** 4,
  KIB: 1024,
  MIB: 1024 ** 2,
  GIB: 1024 ** 3,
  TIB: 1024 ** 4,
};

/** Parse DMR's human-readable sizes (`"690.24 MiB"`) to bytes; unparseable text stays unknown. */
function parseHumanBytes(value: unknown): number | undefined {
  const text = stringOf(value);
  if (text === undefined) return undefined;
  const match = /^([0-9]+(?:\.[0-9]+)?)\s*([A-Za-z]+)$/.exec(text.trim());
  if (match === null) return undefined;
  const multiplier = humanSizeUnits[(match[2] ?? "").toUpperCase()];
  const amount = Number(match[1]);
  if (multiplier === undefined || !Number.isFinite(amount)) return undefined;
  return Math.round(amount * multiplier);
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
  // The real native payload addresses a model by content (`id: "sha256:…"`) and names it in
  // `tags`; identity is the first tag, the digest is reported separately, and `config` carries
  // format/quantization/architecture plus a human-readable size string.
  const config = recordOf(record.config);
  const tags = arrayOf(record.tags)
    .map((tag) => stringOf(tag))
    .filter((tag): tag is string => tag !== undefined);
  const rawId = stringOf(record.id) ?? stringOf(record.model);
  const rawIdIsDigest = rawId?.startsWith("sha256:") ?? false;
  const namedId =
    tags[0] ??
    stringOf(record.name) ??
    stringOf(record.Name) ??
    (rawId !== undefined && !rawIdIsDigest ? rawId : undefined);
  const modelId = namedId ?? rawId;
  if (modelId === undefined) return null;

  const declared = dmrCapabilities(record);
  const info: ModelInfo = {
    engine: ENGINE_ID,
    modelId,
    capabilities: declared.capabilities,
    capabilitiesKnown: declared.known,
    state: dmrState(record),
  };
  const name = tags[0] ?? stringOf(record.name);
  if (name !== undefined) info.name = name;
  const digest = bareDigest(
    stringOf(record.digest) ?? stringOf(record.Digest) ?? (rawId !== undefined ? rawId : undefined),
  );
  if (digest !== undefined) info.digest = digest;
  const sizeBytes =
    numberOf(record.size) ??
    numberOf(record.sizeBytes) ??
    numberOf(record.Size) ??
    parseHumanBytes(stringOf(record.size)) ??
    parseHumanBytes(config?.size) ??
    numberOf(config?.sizeBytes);
  if (sizeBytes !== undefined) info.sizeBytes = sizeBytes;
  const format = stringOf(record.format) ?? stringOf(config?.format);
  if (format !== undefined) info.format = format;
  const architecture =
    stringOf(record.architecture) ?? stringOf(record.arch) ?? stringOf(config?.architecture);
  if (architecture !== undefined) info.architecture = architecture;
  const quantVariant = stringOf(record.quantization) ?? stringOf(config?.quantization);
  if (quantVariant !== undefined) info.quantVariant = quantVariant;
  return info;
}

/** An `/engines/df` payload's byte total when it carries one in any of the usual field spellings. */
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
  // The real `/engines/df` payload splits bytes across the model store and the backend:
  // total usage is their sum, with either side optional.
  const modelsUsage = numberOf(source.models_disk_usage);
  const backendUsage = numberOf(source.default_backend_disk_usage);
  if (modelsUsage !== undefined || backendUsage !== undefined) {
    return (modelsUsage ?? 0) + (backendUsage ?? 0);
  }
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
  // The discovered store root, resolved once per adapter lifetime: installs do not move under
  // a running Worker, and re-probing the volume on every snapshot would spawn the CLI for
  // nothing. A miss stays a miss until restart, exactly like other host seams here.
  let discoveredStoreRoot: string | undefined;
  let storeRootDiscoveryDone = false;

  /** The model-storage volume's host mountpoint (`docker volume inspect`), when Docker answers. */
  async function volumeMountpoint(signal?: AbortSignal): Promise<string | undefined> {
    try {
      const result = await resolved.process.run(
        resolved.dockerBinary ?? "docker",
        ["volume", "inspect", MODELS_VOLUME],
        { signal },
      );
      if (result.exitCode !== 0) return undefined;
      const parsed = JSON.parse(result.stdout) as unknown;
      return stringOf(recordOf(arrayOf(parsed)[0])?.Mountpoint);
    } catch {
      return undefined;
    }
  }

  /**
   * This host's DMR store root, where one is discoverable: `MODELS_PATH`, then the standalone
   * default `~/.docker/models`, then the Docker Engine model-storage volume (by daemon-reported
   * mountpoint, else its rootful default path). Existence-checked; `undefined` when DMR's store
   * is not on this host's filesystem (e.g. a Docker Desktop VM) — weights then simply cannot
   * be located for cross-engine import, never guessed at.
   */
  async function discoverStoreRoot(signal?: AbortSignal): Promise<string | undefined> {
    if (storeRootDiscoveryDone) return discoveredStoreRoot;
    storeRootDiscoveryDone = true;
    const candidates: string[] = [];
    const envRoot = resolved.env?.MODELS_PATH?.trim();
    if (envRoot) candidates.push(envRoot);
    candidates.push(join(resolved.homeDir ?? resolved.env?.HOME ?? homedir(), ".docker", "models"));
    const mountpoint = await volumeMountpoint(signal);
    if (mountpoint !== undefined) candidates.push(mountpoint);
    candidates.push(DEFAULT_VOLUME_ROOT);
    for (const candidate of candidates) {
      const stats = await stat(candidate).catch(() => undefined);
      if (stats?.isDirectory()) {
        discoveredStoreRoot = candidate;
        return candidate;
      }
    }
    return undefined;
  }

  /** Stamp each model's extracted bundle directory (`<root>/bundles/sha256/<digest>/model`) when present. */
  async function applyBundlePaths(models: ModelInfo[], signal?: AbortSignal): Promise<void> {
    if (models.length === 0) return;
    const root = await discoverStoreRoot(signal);
    if (root === undefined) return;
    for (const model of models) {
      if (model.digest === undefined) continue;
      const dir = join(root, "bundles", "sha256", model.digest, "model");
      const stats = await stat(dir).catch(() => undefined);
      if (stats?.isDirectory()) model.storePath = dir;
    }
  }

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
    throw new LocalAiError(
      response.status === 0 ? "LOCAL_AI_ENGINE_UNAVAILABLE" : code,
      httpErrorDetail(response),
    );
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

  /**
   * Tags of models with a resident runner, per `GET /engines/ps`. Best-effort: a DMR build
   * without that route (or an unreachable one) yields an empty set, so residency reads
   * unloaded exactly as it did before the route was crossed in — never a guessed loaded.
   */
  async function residentModelIds(signal?: AbortSignal): Promise<ReadonlySet<string>> {
    const response = await send("/engines/ps", { signal });
    if (!response.ok) return new Set();
    const resident = new Set<string>();
    for (const entry of arrayOf(response.value)) {
      const record = recordOf(entry);
      const name =
        record === null ? undefined : (stringOf(record.model_name) ?? stringOf(record.model));
      if (name !== undefined) resident.add(name);
    }
    return resident;
  }

  /**
   * Per-model context sizes DMR holds from `_configure` calls, keyed by tag and by bare digest.
   * Best-effort like `/engines/ps`: a DMR build without `GET /engines/_configure` yields an
   * empty map, so reported context simply stays unknown — never a guessed default. Entry
   * spellings vary by DMR version (the config nested under `Config`/`config` or flat, the size
   * as `context-size`/`ContextSize`/`contextSize`), so every known spelling is read, bounded.
   */
  async function configuredContextSizes(signal?: AbortSignal): Promise<Map<string, number>> {
    const sizes = new Map<string, number>();
    const response = await send("/engines/_configure", { signal });
    if (!response.ok) return sizes;
    let entries = arrayOf(response.value);
    if (entries.length === 0) {
      const record = recordOf(response.value);
      entries = [...arrayOf(record?.configs), ...arrayOf(record?.models)].slice(0, 256);
    }
    for (const entry of entries.slice(0, 256)) {
      const record = recordOf(entry);
      if (record === null) continue;
      const size = contextSizeOfEntry(record);
      if (size === undefined || !(size > 0)) continue;
      const name = stringOf(record.Model ?? record.model);
      if (name !== undefined) sizes.set(name, size);
      const id = bareDigest(stringOf(record.ModelID ?? record.modelId ?? record.model_id));
      if (id !== undefined) sizes.set(id, size);
    }
    return sizes;
  }

  /** One `_configure` entry's context size, in whichever spelling this DMR version writes. */
  function contextSizeOfEntry(record: Record<string, unknown>): number | undefined {
    const nested = recordOf(record.Config ?? record.config);
    for (const candidate of [nested, record]) {
      const size =
        numberOf(candidate?.["context-size"]) ??
        numberOf(candidate?.ContextSize) ??
        numberOf(candidate?.contextSize);
      if (size !== undefined) return size;
    }
    return undefined;
  }

  /** Cross a configured context size into one model when DMR holds one and none was reported. */
  function applyConfiguredContext(model: ModelInfo, sizes: ReadonlyMap<string, number>): void {
    if (model.contextLength !== undefined) return;
    const size =
      sizes.get(model.modelId) ??
      (model.digest !== undefined ? sizes.get(model.digest) : undefined);
    if (size !== undefined) model.contextLength = size;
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
    // The native list payload carries no state field; residency is the scheduler's runner
    // set, crossed in by tag.
    const resident = await residentModelIds(signal);
    for (const model of models) {
      if (resident.has(model.modelId)) model.state = "loaded";
    }
    if (models.length > 0) {
      const sizes = await configuredContextSizes(signal);
      for (const model of models) applyConfiguredContext(model, sizes);
    }
    await applyBundlePaths(models, signal);
    return models;
  }

  async function inspect(modelId: string, signal?: AbortSignal): Promise<ModelInfo | null> {
    assertLoopback();
    const response = await send(`/models/${modelPath(modelId)}`, { signal });
    if (!response.ok) return null;
    const info = mapDmrModel(response.value) ?? fallbackModel(modelId, "unloaded");
    if ((await residentModelIds(signal)).has(info.modelId)) info.state = "loaded";
    applyConfiguredContext(info, await configuredContextSizes(signal));
    await applyBundlePaths([info], signal);
    return info;
  }

  /**
   * Configure the runner with the profile's context (`POST /engines/_configure`, the call
   * `docker model configure --context-size` makes), for both backends DMR routes by format:
   * llama.cpp `--ctx-size` for GGUF, vLLM `--max-model-len` for safetensors. Returns the
   * configured size, or `undefined` when the profile carries none. A refusal — including 409
   * when a runner is already active under another configuration — throws with the engine's
   * own text, so a context DMR did not take is never reported as serving; unloading and
   * loading again applies it.
   */
  async function configureProfileContext(
    modelId: string,
    options?: { profile?: EngineProfile; signal?: AbortSignal },
  ): Promise<number | undefined> {
    const contextSize =
      options?.profile?.engine === "docker-model-runner"
        ? options.profile.contextLength
        : undefined;
    if (contextSize === undefined || !(contextSize > 0)) return undefined;
    const configured = await send("/engines/_configure", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: modelId, "context-size": contextSize }),
      signal: options?.signal,
    });
    if (!configured.ok) {
      throw new LocalAiError(
        configured.status === 0 ? "LOCAL_AI_ENGINE_UNAVAILABLE" : "LOCAL_AI_FAILED",
        httpErrorDetail(configured),
      );
    }
    return contextSize;
  }

  async function loadOrUnload(
    modelId: string,
    loaded: boolean,
    options?: { profile?: EngineProfile; signal?: AbortSignal },
  ): Promise<ModelInfo> {
    assertLoopback(options?.profile);
    const contextSize = loaded ? await configureProfileContext(modelId, options) : undefined;
    if (loaded) {
      // No native load route exists: a preload-only inference request makes the scheduler
      // start the model's runner (and fail here, with the backend's own refusal text, when
      // it cannot) without generating anything.
      await requestOrThrow(
        "/engines/v1/chat/completions",
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-preload-only": "true" },
          body: JSON.stringify({ model: modelId }),
          signal: options?.signal,
        },
        "LOCAL_AI_FAILED",
      );
    } else {
      await requestOrThrow(
        "/engines/unload",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ models: [modelId] }),
          signal: options?.signal,
        },
        "LOCAL_AI_FAILED",
      );
    }
    const info =
      (await inspect(modelId, options?.signal).catch(() => null)) ??
      fallbackModel(modelId, loaded ? "loaded" : "unloaded");
    // The request above succeeded, so residency now matches the operation just performed.
    info.state = loaded ? "loaded" : "unloaded";
    // The context just configured is the context this load serves, even where the inspect
    // payload (or an older DMR's `_configure` read) does not say so yet.
    if (contextSize !== undefined) info.contextLength = contextSize;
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

    async install(request) {
      // DMR is part of Docker: the only automatable install step is Docker itself (privileged,
      // via the injected runner). The model-runner plugin's host TCP audience is a Docker
      // Desktop/engine setting, so a present Docker with an unreachable service — or a missing
      // `docker model` plugin — is reported as owner instructions (`LOCAL_AI_UNSUPPORTED`),
      // never faked into readiness.
      const detection = await detect(request.signal).catch(() => undefined);
      if (detection?.available) {
        request.onProgress?.({ state: "succeeded" });
        return { status: "installed" as const };
      }
      const dockerBinary = resolved.dockerBinary ?? "docker";
      if (resolved.which(dockerBinary) === null) {
        const installed = await installDockerWithPrivileges(
          resolved,
          request.runPrivileged,
          request.signal,
        );
        if (!installed) throw new LocalAiError("LOCAL_AI_SUDO_REQUIRED");
      }
      throw new LocalAiError("LOCAL_AI_UNSUPPORTED");
    },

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
        if (!response.ok) {
          throw new LocalAiError("LOCAL_AI_DOWNLOAD_FAILED", httpErrorDetail(response));
        }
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
      const root = await discoverStoreRoot(signal);
      if (root !== undefined) info.root = root;
      const response = await send("/engines/df", { signal });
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
      if (result.exitCode !== 0 && dockerPermissionDenied(result) && resolved.runPrivileged) {
        // Socket refused this account: retry the packaging once through the host's privileged
        // seam (the Worker host's stored credential), exactly like the shared Docker runner.
        try {
          const elevated = await resolved.runPrivileged(dockerFile, args, {
            signal: request.signal,
          });
          result = {
            stdout: elevated.stdout ?? "",
            stderr: elevated.stderr ?? "",
            exitCode: elevated.exitCode,
          };
        } catch {
          // Keep the original refusal; it surfaces as the failure below.
        }
      }
      if (result.exitCode !== 0) {
        throw new LocalAiError(
          "LOCAL_AI_FAILED",
          errorDetailFromText(`${result.stderr}\n${result.stdout}`),
        );
      }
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
