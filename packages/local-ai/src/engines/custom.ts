import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { resolveDeps } from "../defaults.js";
import { LocalAiError } from "../errors.js";
import type {
  CapabilityKind,
  CustomImageDeclaration,
  EngineAdapter,
  EngineDetection,
  LocalAiDeps,
  LocalImportRequest,
  ModelInfo,
  OperationOptions,
  PullRequest,
  StoreRootInfo,
} from "../types.js";
import {
  boundedLogLines,
  createDockerRunner,
  dockerContainerSlug,
  dockerStatusState,
  pollHttpOk,
  reportOperationProgress,
  type DockerContainerInfo,
  type DockerRunner,
} from "./docker.js";

/*
 * Custom-image adapter (task 1.5): operator declarations stored on the machine (image, argv,
 * loopback port, health path, capability kinds, env var _names_) run through the same Docker
 * path as vLLM — container `radium-custom-<id>`, loopback publish, argv arrays only. Nothing
 * here assumes the OpenAI shape: health, endpoint kind, and capabilities all come from the
 * declaration, and secret values are read from the host environment at start, passed to the
 * docker CLI as `-e NAME=value`, and never written into a ModelInfo, detection, or error.
 */

const ENGINE_ID = "custom-image" as const;
const CONTAINER_PREFIX = "radium-custom-";
const HEALTH_TIMEOUT_MS = 30_000;
const HEALTH_INTERVAL_MS = 100;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Whether `value` is one of the harmonized capability kinds. */
function isCapabilityKind(value: unknown): value is CapabilityKind {
  return (
    value === "chat" ||
    value === "embeddings" ||
    value === "image-generation" ||
    value === "ocr" ||
    value === "video"
  );
}

/** Narrow an untrusted entry to a string-keyed record for field-wise validation. */
function recordOfEntry(entry: unknown): Record<string, unknown> | null {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
  return Object.fromEntries(Object.entries(entry));
}

/** A trimmed non-empty string field within `maxLength`, or `undefined` when invalid/absent. */
function boundedStringField(
  record: Record<string, unknown>,
  field: string,
  maxLength: number,
): string | undefined {
  const value = record[field];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) return undefined;
  return trimmed;
}

/** An array-of-strings field (each a non-blank string), or `undefined` when invalid/absent. */
function stringArrayField(
  record: Record<string, unknown>,
  field: string,
  maxItems: number,
): string[] | undefined {
  const value = record[field];
  if (!Array.isArray(value) || value.length > maxItems) return undefined;
  const items: string[] = [];
  for (const token of value as unknown[]) {
    if (typeof token !== "string" || token.trim().length === 0 || token.length > 256) {
      return undefined;
    }
    items.push(token);
  }
  return items;
}

/** Validate a capabilities field: a non-empty array of known kinds, de-duplicated in order. */
function parseCapabilities(value: unknown): CapabilityKind[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > 16) return undefined;
  const capabilities: CapabilityKind[] = [];
  for (const token of value as unknown[]) {
    if (!isCapabilityKind(token)) return undefined;
    if (!capabilities.includes(token)) capabilities.push(token);
  }
  return capabilities;
}

/** Validate env var _names_: valid identifiers, de-duplicated in order; values never appear. */
function parseEnvNames(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > 32) return undefined;
  const names: string[] = [];
  for (const token of value as unknown[]) {
    if (typeof token !== "string") return undefined;
    const name = token.trim();
    if (name.length === 0 || name.length > 128 || !ENV_NAME_PATTERN.test(name)) return undefined;
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

/**
 * Validate one declaration entry against the fields the adapter actually uses. Required:
 * `id`, `image`, `port` (1–65535), `healthPath`, `capabilities` (known kinds), and `argv`
 * (array of strings). `envNames` defaults to `[]` and `endpointKind` to `"custom"`, mirroring
 * the wire schema. Anything invalid — or any unknown extra field — is dropped, never thrown.
 */
function parseCustomImageDeclaration(entry: unknown): CustomImageDeclaration | null {
  const record = recordOfEntry(entry);
  if (record === null) return null;
  const id = boundedStringField(record, "id", 128);
  if (id === undefined) return null;
  const image = boundedStringField(record, "image", 256);
  if (image === undefined) return null;
  const port = record.port;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  const healthPath = boundedStringField(record, "healthPath", 256);
  if (healthPath === undefined) return null;
  const argv = stringArrayField(record, "argv", 64);
  if (argv === undefined) return null;
  const capabilities = parseCapabilities(record.capabilities);
  if (capabilities === undefined) return null;
  const envNames = "envNames" in record ? parseEnvNames(record.envNames) : [];
  if (envNames === undefined) return null;
  const endpointKindRaw: unknown = "endpointKind" in record ? record.endpointKind : "custom";
  if (endpointKindRaw !== "openai-compatible" && endpointKindRaw !== "custom") return null;
  return {
    id,
    image,
    argv,
    port,
    healthPath,
    capabilities,
    envNames,
    endpointKind: endpointKindRaw,
  };
}

/**
 * Narrow an untrusted value into custom-image declarations. Accepted shapes: an array of
 * entries, an object with an `images` (or `customImages`) array, or a single declaration
 * object. Invalid entries are skipped and duplicate ids keep the last entry, so a malformed
 * machine-local file degrades to the valid declarations instead of throwing.
 */
export function parseCustomImageDeclarations(value: unknown): CustomImageDeclaration[] {
  let entries: unknown[] = [];
  if (Array.isArray(value)) {
    entries = value as unknown[];
  } else if (typeof value === "object" && value !== null) {
    const record = recordOfEntry(value);
    if (record !== null && Array.isArray(record.images)) {
      entries = record.images as unknown[];
    } else if (record !== null && Array.isArray(record.customImages)) {
      entries = record.customImages as unknown[];
    } else {
      entries = [value];
    }
  } else {
    return [];
  }
  const byId = new Map<string, CustomImageDeclaration>();
  for (const entry of entries) {
    const declaration = parseCustomImageDeclaration(entry);
    if (declaration !== null) byId.set(declaration.id, declaration);
  }
  return [...byId.values()];
}

/** Create the custom-image adapter; all host access goes through the injected deps. */
export function createCustomImageAdapter(deps: LocalAiDeps): EngineAdapter {
  const resolved = resolveDeps(deps);
  const runner: DockerRunner = createDockerRunner(resolved);
  const fetchFn = resolved.fetch;
  const started = new Set<string>();
  const sessionDeclarations = new Map<string, CustomImageDeclaration>();
  const rawOverride = resolved.endpoints?.[ENGINE_ID];
  const trimmedOverride = rawOverride?.replace(/\/+$/, "");
  const endpointOverride =
    trimmedOverride && trimmedOverride.length > 0 ? trimmedOverride : undefined;

  function containerNameFor(id: string): string {
    return `${CONTAINER_PREFIX}${dockerContainerSlug(id)}`;
  }

  function storeRootInfo(): StoreRootInfo {
    const info: StoreRootInfo = { engine: ENGINE_ID, relocatable: true };
    if (resolved.stateDirectory) info.root = resolved.stateDirectory;
    return info;
  }

  /**
   * All declarations this adapter serves: machine-local `custom-images.json` under the state
   * directory first, then `deps.customImages`, then session declarations recorded from
   * start/stop profiles — each layer overriding earlier entries with the same id. An
   * unreadable or malformed file never throws out of detect/list.
   */
  async function loadDeclarations(): Promise<CustomImageDeclaration[]> {
    const byId = new Map<string, CustomImageDeclaration>();
    if (resolved.stateDirectory) {
      try {
        const text = await readFile(join(resolved.stateDirectory, "custom-images.json"), "utf8");
        for (const declaration of parseCustomImageDeclarations(JSON.parse(text) as unknown)) {
          byId.set(declaration.id, declaration);
        }
      } catch {
        // Missing/unreadable/invalid machine-local declarations simply contribute nothing.
      }
    }
    for (const declaration of parseCustomImageDeclarations(resolved.customImages ?? [])) {
      byId.set(declaration.id, declaration);
    }
    for (const declaration of sessionDeclarations.values()) {
      byId.set(declaration.id, declaration);
    }
    return [...byId.values()];
  }

  /** The declaration a profile carries, validated the same way as machine-local entries. */
  function profileDeclaration(
    options: OperationOptions | undefined,
  ): CustomImageDeclaration | undefined {
    if (options?.profile?.engine !== ENGINE_ID) return undefined;
    return parseCustomImageDeclarations([options.profile.declaration])[0];
  }

  /** Resolve the declaration for a start: a matching profile declaration wins and is recorded. */
  async function resolveDeclaration(
    modelId: string | undefined,
    options?: OperationOptions,
  ): Promise<CustomImageDeclaration | null> {
    const fromProfile = profileDeclaration(options);
    if (fromProfile && (modelId === undefined || fromProfile.id === modelId)) {
      sessionDeclarations.set(fromProfile.id, fromProfile);
      return fromProfile;
    }
    if (modelId === undefined) return null;
    const declarations = await loadDeclarations();
    return declarations.find((declaration) => declaration.id === modelId) ?? null;
  }

  /** Health URLs for a declaration: an endpoints override first, then the declared port. */
  function healthUrlsFor(declaration: CustomImageDeclaration): string[] {
    const suffix = `/${declaration.healthPath.replace(/^\/+/, "")}`;
    const urls: string[] = [];
    if (endpointOverride) urls.push(`${endpointOverride}${suffix}`);
    const declared = `http://127.0.0.1:${declaration.port}${suffix}`;
    if (!urls.includes(declared)) urls.push(declared);
    return urls;
  }

  function infoFor(declaration: CustomImageDeclaration, state: ModelInfo["state"]): ModelInfo {
    const info: ModelInfo = {
      engine: ENGINE_ID,
      modelId: declaration.id,
      name: declaration.id,
      capabilities: [...declaration.capabilities],
      capabilitiesKnown: true,
      state,
    };
    if (state === "loaded") {
      info.endpoint =
        declaration.endpointKind === "openai-compatible"
          ? {
              url: `http://127.0.0.1:${declaration.port}`,
              kind: declaration.endpointKind,
              upstreamModelId: declaration.id,
            }
          : { url: `http://127.0.0.1:${declaration.port}`, kind: declaration.endpointKind };
    }
    return info;
  }

  async function detect(signal?: AbortSignal): Promise<EngineDetection> {
    try {
      // Declarations are config, not engine presence: detection reports Docker, and a
      // malformed declarations file must never mask an otherwise healthy host.
      await loadDeclarations().catch(() => []);
      const availability = await runner.available(signal);
      if (!availability.ok) {
        const detection: EngineDetection = {
          engine: ENGINE_ID,
          available: false,
          reason: "docker-unavailable",
          unloadSupport: "stop-mapped",
        };
        const root = storeRootInfo().root;
        if (root !== undefined) detection.storeRoot = root;
        return detection;
      }
      const detection: EngineDetection = {
        engine: ENGINE_ID,
        available: true,
        unloadSupport: "stop-mapped",
      };
      if (availability.version !== undefined) detection.version = availability.version;
      const root = storeRootInfo().root;
      if (root !== undefined) detection.storeRoot = root;
      return detection;
    } catch {
      return {
        engine: ENGINE_ID,
        available: false,
        reason: "docker-unavailable",
        unloadSupport: "stop-mapped",
      };
    }
  }

  async function list(signal?: AbortSignal): Promise<ModelInfo[]> {
    const declarations = await loadDeclarations();
    let containers: DockerContainerInfo[] = [];
    let dockerKnown = true;
    try {
      containers = await runner.listContainers(CONTAINER_PREFIX, { signal });
    } catch {
      dockerKnown = false;
      containers = [];
    }
    const byName = new Map(containers.map((container) => [container.name, container]));
    return declarations.map((declaration) => {
      const container = byName.get(containerNameFor(declaration.id));
      if (!container) return infoFor(declaration, dockerKnown ? "unloaded" : "unknown");
      return infoFor(declaration, dockerStatusState(container.status));
    });
  }

  async function inspect(modelId: string, signal?: AbortSignal): Promise<ModelInfo | null> {
    const models = await list(signal);
    return models.find((model) => model.modelId === modelId) ?? null;
  }

  async function start(
    modelId: string | undefined,
    options?: OperationOptions,
  ): Promise<ModelInfo | null> {
    const declaration = await resolveDeclaration(modelId, options);
    if (declaration === null) {
      reportOperationProgress(options, "failed");
      throw new LocalAiError("LOCAL_AI_FAILED");
    }
    // Env values come only from the host's own environment (`deps.env`). Each declared name
    // is passed as `-e NAME=value` — `-e NAME` alone would silently read the docker _client's_
    // environment, which is not the injected deps env — and a name with no host value fails
    // the start instead of inventing one. Values travel only into the docker CLI process we
    // spawn on this host; they are never logged, reported, or carried in any returned shape
    // (errors here are fixed codes carrying no argv).
    const envArgs: string[] = [];
    for (const name of declaration.envNames) {
      const value = resolved.env?.[name];
      if (value === undefined) {
        reportOperationProgress(options, "failed");
        throw new LocalAiError("LOCAL_AI_FAILED");
      }
      envArgs.push("-e", `${name}=${value}`);
    }
    reportOperationProgress(options, "running");
    try {
      const result = await runner.runContainer(
        [
          "-d",
          "--name",
          containerNameFor(declaration.id),
          "-p",
          `127.0.0.1:${declaration.port}:${declaration.port}`,
          ...envArgs,
          declaration.image,
          ...declaration.argv,
        ],
        { signal: options?.signal },
      );
      if (result.exitCode !== 0) throw new LocalAiError("LOCAL_AI_FAILED");
      started.add(declaration.id);
      const healthy = await pollHttpOk(fetchFn, healthUrlsFor(declaration), {
        signal: options?.signal,
        now: resolved.now,
        timeoutMs: HEALTH_TIMEOUT_MS,
        intervalMs: HEALTH_INTERVAL_MS,
      });
      if (!healthy) throw new LocalAiError("LOCAL_AI_FAILED");
    } catch (error) {
      reportOperationProgress(options, "failed");
      throw error instanceof LocalAiError ? error : new LocalAiError("LOCAL_AI_FAILED");
    }
    reportOperationProgress(options, "succeeded");
    return infoFor(declaration, "loaded");
  }

  async function stop(
    modelId: string | undefined,
    options?: OperationOptions,
  ): Promise<ModelInfo | null> {
    if (modelId === undefined) {
      // No model named: stop the custom containers this session started, best effort.
      for (const id of started) {
        try {
          await runner.stopContainer(containerNameFor(id), { signal: options?.signal });
        } catch {
          // Shutdown is best-effort per container; one failure must not strand the rest.
        }
        started.delete(id);
      }
      return null;
    }
    const fromProfile = profileDeclaration(options);
    if (fromProfile && fromProfile.id === modelId) {
      sessionDeclarations.set(fromProfile.id, fromProfile);
    }
    const declarations = await loadDeclarations();
    const declaration =
      declarations.find((entry) => entry.id === modelId) ??
      (fromProfile?.id === modelId ? fromProfile : undefined);
    reportOperationProgress(options, "running");
    try {
      // Tolerate an already-stopped/absent container (non-zero exit): the model is stopped.
      await runner.stopContainer(containerNameFor(modelId), { signal: options?.signal });
    } catch (error) {
      reportOperationProgress(options, "failed");
      throw error instanceof LocalAiError ? error : new LocalAiError("LOCAL_AI_FAILED");
    }
    started.delete(modelId);
    reportOperationProgress(options, "succeeded");
    return declaration
      ? infoFor(declaration, "stopped")
      : {
          engine: ENGINE_ID,
          modelId,
          capabilities: [],
          capabilitiesKnown: false,
          state: "stopped",
        };
  }

  async function remove(modelId: string, options?: OperationOptions): Promise<void> {
    const declarations = await loadDeclarations().catch(() => [] as CustomImageDeclaration[]);
    const declaration = declarations.find((entry) => entry.id === modelId);
    const name = containerNameFor(declaration?.id ?? modelId);
    try {
      await runner.stopContainer(name, { signal: options?.signal });
    } catch (error) {
      if (error instanceof LocalAiError && error.code === "LOCAL_AI_ENGINE_UNAVAILABLE") {
        throw error;
      }
      // Absent container: nothing to stop, removal below still runs.
    }
    // Non-zero stop/rm exits mean the container was already absent; both are tolerated.
    await runner.removeContainer(name, { signal: options?.signal });
    started.delete(modelId);
    if (declaration) started.delete(declaration.id);
    // The declaration itself is machine config, not a container: removal stops and deletes
    // only the container, so the model stays declared (unloaded) for a later start.
  }

  async function health(signal?: AbortSignal): Promise<boolean> {
    const declarations = await loadDeclarations().catch(() => [] as CustomImageDeclaration[]);
    for (const declaration of declarations) {
      const healthy = await pollHttpOk(fetchFn, healthUrlsFor(declaration), {
        signal,
        now: resolved.now,
        timeoutMs: 0,
        intervalMs: HEALTH_INTERVAL_MS,
      });
      if (healthy) return true;
    }
    return false;
  }

  async function tailLog(lines?: number, signal?: AbortSignal): Promise<string[]> {
    let containers: DockerContainerInfo[] = [];
    try {
      containers = await runner.listContainers(CONTAINER_PREFIX, { signal });
    } catch {
      return [];
    }
    const container = containers[0];
    if (!container) return [];
    try {
      const result = await runner.logs(container.name, lines, { signal });
      if (result.exitCode !== 0) return [];
      return boundedLogLines(result.stdout, lines);
    } catch {
      return [];
    }
  }

  return {
    id: ENGINE_ID,

    detect,

    capabilityMatrix() {
      return { engine: ENGINE_ID, formats: ["custom"], unloadSupport: "stop-mapped" };
    },

    list,
    inspect,

    async pull(request: PullRequest): Promise<ModelInfo> {
      // The declaration is the unit of a custom image: there is no per-model pull (docker
      // fetches the declared image itself when a start first needs it).
      request.onProgress?.({ state: "failed" });
      throw new LocalAiError("LOCAL_AI_UNSUPPORTED");
    },

    remove,

    async load(modelId, options) {
      const info = await start(modelId, options);
      if (info === null) throw new LocalAiError("LOCAL_AI_FAILED");
      return info;
    },

    async unload(modelId, options) {
      const info = await stop(modelId, options);
      if (info === null) throw new LocalAiError("LOCAL_AI_FAILED");
      return info;
    },

    start,
    stop,
    health,
    tailLog,

    async storeRoot() {
      return storeRootInfo();
    },

    async importLocal(_request: LocalImportRequest): Promise<ModelInfo> {
      // A custom image declares its own contract; there are no weights to import into it.
      throw new LocalAiError("LOCAL_AI_UNSUPPORTED");
    },

    async close(): Promise<void> {
      // Containers are docker-managed, but the ones this session started are owned here:
      // stop each best-effort so shutdown does not leave them serving.
      for (const id of started) {
        try {
          await runner.stopContainer(containerNameFor(id));
        } catch {
          // Best effort: a missing docker binary at shutdown must not mask the shutdown.
        }
        started.delete(id);
      }
    },
  };
}
