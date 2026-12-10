import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { resolveDeps } from "../defaults.js";
import { boundedErrorDetail, LocalAiError } from "../errors.js";
import { LOCAL_AI_PRESETS, presetById, presetLaunchForVendor } from "../presets.js";
import type {
  CapabilityKind,
  CustomImageDeclaration,
  EngineAdapter,
  EngineDetection,
  KvEvidence,
  LocalAiDeps,
  LocalImportRequest,
  ModelInfo,
  OperationOptions,
  PullRequest,
  StoreRootInfo,
} from "../types.js";
import {
  boundedDockerLogLines,
  createDockerRunner,
  detectDockerGpuVendor,
  dockerContainerLogDetail,
  dockerContainerRunning,
  dockerImagePresent,
  dockerContainerSlug,
  dockerErrorDetail,
  dockerFailureCode,
  dockerImageAbsent,
  dockerStatusState,
  ensureDockerImagesForInstall,
  parseServingRequestGauges,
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
// A cold start may pull the image and download weights inside the container; the health poll
// budget covers that, at a gentler cadence than a warm-engine probe.
const HEALTH_TIMEOUT_MS = 600_000;
const HEALTH_INTERVAL_MS = 500;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Built-in preset ids: offered as pull options, listed as models only once their image is present. */
const PRESET_IDS: ReadonlySet<string> = new Set(LOCAL_AI_PRESETS.map((preset) => preset.id));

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
  const containerPortRaw = record.containerPort;
  const containerPort =
    typeof containerPortRaw === "number" &&
    Number.isInteger(containerPortRaw) &&
    containerPortRaw >= 1 &&
    containerPortRaw <= 65535
      ? containerPortRaw
      : undefined;
  const positiveInt = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 10_000_000
      ? value
      : undefined;
  const kvRecord = recordOfEntry(record.kv);
  const kvLayers = kvRecord === null ? undefined : positiveInt(kvRecord.layers);
  const kvHeads = kvRecord === null ? undefined : positiveInt(kvRecord.kvHeads);
  const kvHeadDim = kvRecord === null ? undefined : positiveInt(kvRecord.headDim);
  const kv: KvEvidence | undefined =
    kvLayers !== undefined && kvHeads !== undefined && kvHeadDim !== undefined
      ? { layers: kvLayers, kvHeads, headDim: kvHeadDim }
      : undefined;
  const declaration: CustomImageDeclaration = {
    id,
    image,
    argv,
    port,
    healthPath,
    capabilities,
    envNames,
    endpointKind: endpointKindRaw,
  };
  const label = boundedStringField(record, "label", 256);
  if (label !== undefined) declaration.label = label;
  const endpointPath = boundedStringField(record, "endpointPath", 128);
  if (endpointPath !== undefined) declaration.endpointPath = endpointPath;
  const metricsPath = boundedStringField(record, "metricsPath", 256);
  if (metricsPath !== undefined) declaration.metricsPath = metricsPath;
  if (containerPort !== undefined) declaration.containerPort = containerPort;
  const gpuFlags = stringArrayField(record, "gpuFlags", 16);
  if (gpuFlags !== undefined && gpuFlags.length > 0) declaration.gpuFlags = gpuFlags;
  const mounts = stringArrayField(record, "mounts", 16);
  if (mounts !== undefined && mounts.length > 0) declaration.mounts = mounts;
  const reference = boundedStringField(record, "reference", 512);
  if (reference !== undefined) declaration.reference = reference;
  const defaultContextLength = positiveInt(record.defaultContextLength);
  if (defaultContextLength !== undefined) declaration.defaultContextLength = defaultContextLength;
  const trainedMaxContext = positiveInt(record.trainedMaxContext);
  if (trainedMaxContext !== undefined) declaration.trainedMaxContext = trainedMaxContext;
  if (kv !== undefined) declaration.kv = kv;
  const weightsRaw = record.weightsBytes;
  if (typeof weightsRaw === "number" && Number.isInteger(weightsRaw) && weightsRaw > 0) {
    declaration.weightsBytes = weightsRaw;
  }
  return declaration;
}

/**
 * Render a declaration's argv template: `{model}` becomes the model reference and `{context}`
 * the effective context (profile first, then the declaration default). An unresolved
 * `{context}` drops its token and the flag token before it, so `--max-model-len {context}`
 * never reaches the process half-formed; any other token passes through verbatim.
 */
export function renderCustomArgv(
  declaration: CustomImageDeclaration,
  options: { contextLength?: number },
): string[] {
  const model = declaration.reference ?? declaration.id;
  const context = options.contextLength ?? declaration.defaultContextLength;
  const rendered: string[] = [];
  for (const token of declaration.argv) {
    if (token === "{context}") {
      if (context === undefined) {
        const previous = rendered[rendered.length - 1];
        if (previous !== undefined && previous.startsWith("--")) rendered.pop();
        continue;
      }
      rendered.push(String(context));
      continue;
    }
    rendered.push(token.replaceAll("{model}", model));
  }
  return rendered;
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

/**
 * The Hugging Face hub-cache directory name for an `owner/repo` reference (`models--owner--repo`),
 * or `undefined` when the reference is not exactly that shape. Segments must start alphanumeric,
 * so the derived name can never contain a path separator or a traversal segment — preset weight
 * deletion stays confined to the one cache entry it names.
 */
function hfCacheEntryName(reference: string): string | undefined {
  const parts = reference.split("/");
  if (parts.length !== 2) return undefined;
  const [owner, repo] = parts as [string, string];
  const segment = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
  if (!segment.test(owner) || !segment.test(repo)) return undefined;
  return `models--${owner}--${repo}`;
}

/** Create the custom-image adapter; all host access goes through the injected deps. */
export function createCustomImageAdapter(deps: LocalAiDeps): EngineAdapter {
  const resolved = resolveDeps(deps);
  const runner: DockerRunner = createDockerRunner(resolved);
  const fetchFn = resolved.fetch;
  const started = new Set<string>();
  // Declarations whose images this session pulled successfully. Remembering them lets a
  // preset list immediately after install even when the image arrived under the install's
  // one-command privilege and this account still cannot inspect it (socket permission).
  const pulled = new Set<string>();
  const sessionDeclarations = new Map<string, CustomImageDeclaration>();
  const rawOverride = resolved.endpoints?.[ENGINE_ID];
  const trimmedOverride = rawOverride?.replace(/\/+$/, "");
  const endpointOverride =
    trimmedOverride && trimmedOverride.length > 0 ? trimmedOverride : undefined;

  function containerNameFor(id: string): string {
    return `${CONTAINER_PREFIX}${dockerContainerSlug(id)}`;
  }

  /**
   * Resolve a declaration against its preset recipe on this host's detected GPU vendor. Only
   * a declaration still carrying the preset's own image (an operator override under the same
   * id is their recipe and launches verbatim) resolves through the registry: a per-vendor
   * variant wins when present, a known mismatch with no variant reports `blocked` so the
   * caller fails unsupported before any container or pull exists.
   */
  async function presetLaunchFor(declaration: CustomImageDeclaration) {
    const preset = presetById(declaration.id);
    if (
      preset === undefined ||
      preset.image !== declaration.image ||
      (preset.gpuVendor === undefined && preset.vendorVariants === undefined)
    ) {
      return undefined;
    }
    return presetLaunchForVendor(preset, await detectDockerGpuVendor(resolved));
  }

  /**
   * Stop and delete one declaration's container, tolerating its absence (non-zero stop/rm exits
   * mean already gone). A missing Docker binary still surfaces as engine-unavailable, exactly as
   * `remove` has always reported it. Shared by remove (container only) and uninstall (container
   * first, so the image it references can actually be removed).
   */
  async function removeContainerFor(id: string, signal?: AbortSignal): Promise<void> {
    const name = containerNameFor(id);
    try {
      await runner.stopContainer(name, { signal });
    } catch (error) {
      if (error instanceof LocalAiError && error.code === "LOCAL_AI_ENGINE_UNAVAILABLE") {
        throw error;
      }
      // Absent container: nothing to stop, removal below still runs.
    }
    await runner.removeContainer(name, { signal });
    started.delete(id);
  }

  /**
   * Delete a preset's downloaded weights from the shared HF cache this adapter mounts at start
   * (`<stateDirectory>/hf-cache`): the `models--owner--repo` hub entry for the preset's
   * reference, plus its lock entry. Only a declaration still carrying the preset's own image
   * qualifies — an operator override under the same id keeps its weights wherever its own mounts
   * put them — and only while no other declaration serves the same reference (shared weights stay,
   * per the digest-index rule). No state directory means no host cache was ever mounted, so there
   * is nothing to delete. This is the one scoped exception to "uninstall never touches weights".
   */
  async function deletePresetWeights(
    declaration: CustomImageDeclaration,
    declarations: readonly CustomImageDeclaration[],
  ): Promise<void> {
    const preset = presetById(declaration.id);
    if (preset === undefined || preset.image !== declaration.image) return;
    const reference = preset.reference ?? declaration.reference;
    if (reference === undefined || resolved.stateDirectory === undefined) return;
    const entry = hfCacheEntryName(reference);
    if (entry === undefined) return;
    const shared = declarations.some(
      (other) => other.id !== declaration.id && other.reference === reference,
    );
    if (shared) return;
    const hub = join(resolved.stateDirectory, "hf-cache", "hub");
    for (const target of [join(hub, entry), join(hub, ".locks", entry)]) {
      if (!target.startsWith(`${hub}/`)) continue;
      await rm(target, { recursive: true, force: true });
    }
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

  function infoFor(
    declaration: CustomImageDeclaration,
    state: ModelInfo["state"],
    effectiveContextLength?: number,
  ): ModelInfo {
    const info: ModelInfo = {
      engine: ENGINE_ID,
      modelId: declaration.id,
      name: declaration.label ?? declaration.id,
      capabilities: [...declaration.capabilities],
      capabilitiesKnown: true,
      state,
    };
    if (declaration.trainedMaxContext !== undefined) {
      info.trainedMaxContext = declaration.trainedMaxContext;
    }
    if (declaration.kv !== undefined) info.kv = { ...declaration.kv };
    if (declaration.weightsBytes !== undefined) info.sizeBytes = declaration.weightsBytes;
    info.declaration = { ...declaration };
    const contextLength = effectiveContextLength ?? declaration.defaultContextLength;
    if (contextLength !== undefined) info.contextLength = contextLength;
    if (state === "loaded") {
      const url = `http://127.0.0.1:${declaration.port}${declaration.endpointPath ?? ""}`;
      info.endpoint =
        declaration.endpointKind === "openai-compatible"
          ? {
              url,
              kind: declaration.endpointKind,
              upstreamModelId: declaration.reference ?? declaration.id,
              ...(contextLength !== undefined ? { contextLength } : {}),
            }
          : { url, kind: declaration.endpointKind };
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
          reason: availability.permissionDenied ? "docker-permission-denied" : "docker-unavailable",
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
    // Built-in presets are pull options, not forced models: a preset declaration lists as a
    // model only once its image is on the machine, this session pulled it, its container
    // exists, or this session started it. Machine-local declarations always list as before.
    const visible: CustomImageDeclaration[] = [];
    for (const declaration of declarations) {
      if (!PRESET_IDS.has(declaration.id)) {
        visible.push(declaration);
      } else if (
        byName.has(containerNameFor(declaration.id)) ||
        started.has(declaration.id) ||
        pulled.has(declaration.id) ||
        (dockerKnown && (await dockerImagePresent(runner, declaration.image, { signal })))
      ) {
        visible.push(declaration);
      }
    }
    const infos = visible.map((declaration) => {
      const container = byName.get(containerNameFor(declaration.id));
      if (!container) return infoFor(declaration, dockerKnown ? "unloaded" : "unknown");
      return infoFor(declaration, dockerStatusState(container.status));
    });
    // Loaded declarations that declare a metrics path (vLLM-family presets) report live
    // request counts; every failure or absence stays unknown, never a fabricated zero.
    for (const [index, declaration] of visible.entries()) {
      const info = infos[index];
      if (!info || info.state !== "loaded" || !declaration.metricsPath) continue;
      try {
        const suffix = `/${declaration.metricsPath.replace(/^\/+/, "")}`;
        const response = await fetchFn(`http://127.0.0.1:${declaration.port}${suffix}`, {
          signal: signal ?? AbortSignal.timeout(2_000),
        });
        if (!response.ok) continue;
        const gauges = parseServingRequestGauges(await response.text());
        if (gauges.active !== undefined) info.activeRequests = gauges.active;
        if (gauges.waiting !== undefined) info.waitingRequests = gauges.waiting;
      } catch {
        // Metrics are advisory load colour; a failed read leaves the counts absent.
      }
    }
    return infos;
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
    const profileContext =
      options?.profile?.engine === ENGINE_ID ? options.profile.contextLength : undefined;
    const effectiveContext = profileContext ?? declaration.defaultContextLength;
    // A declaration may name its own mounts; the shared HF cache under the state directory keeps
    // hub weights on the host across container recreations (vLLM-style images download there).
    const mounts = [...(declaration.mounts ?? [])];
    if (resolved.stateDirectory) {
      const cacheDir = join(resolved.stateDirectory, "hf-cache");
      try {
        await mkdir(cacheDir, { recursive: true });
        mounts.push(`${cacheDir}:/root/.cache/huggingface`);
      } catch {
        // Cache mount is an optimization; a failed mkdir must not block the start.
      }
    }
    reportOperationProgress(options, "running");
    try {
      const launch = await presetLaunchFor(declaration);
      if (launch?.blocked) throw new LocalAiError("LOCAL_AI_UNSUPPORTED");
      const result = await runner.runContainer(
        [
          "-d",
          "--name",
          containerNameFor(declaration.id),
          "-p",
          `127.0.0.1:${declaration.port}:${declaration.containerPort ?? declaration.port}`,
          ...(launch?.gpuFlags ?? declaration.gpuFlags ?? []),
          ...mounts.flatMap((mount) => ["-v", mount]),
          ...envArgs,
          launch?.image ?? declaration.image,
          ...renderCustomArgv(declaration, { contextLength: effectiveContext }),
        ],
        { signal: options?.signal },
      );
      if (result.exitCode !== 0) {
        const detail = dockerErrorDetail(result);
        throw new LocalAiError(
          dockerFailureCode(result, "LOCAL_AI_FAILED"),
          detail.length > 0
            ? detail
            : [
                `docker run for ${declaration.id} failed (exit ${result.exitCode}) and printed no output`,
              ],
        );
      }
      started.add(declaration.id);
      const healthy = await pollHttpOk(fetchFn, healthUrlsFor(declaration), {
        signal: options?.signal,
        now: resolved.now,
        timeoutMs: HEALTH_TIMEOUT_MS,
        intervalMs: HEALTH_INTERVAL_MS,
        // A container that died at startup (bad flags, instant crash) fails the load at once
        // instead of leaving the surface on "starting" for the whole health deadline.
        stillRunning: () =>
          dockerContainerRunning(runner, containerNameFor(declaration.id), {
            signal: options?.signal,
          }),
      });
      if (!healthy) {
        // The container never answered (it died at startup, or is still loading past the
        // deadline): its own logs are the explanation, so attach the bounded tail.
        const detail = await dockerContainerLogDetail(runner, containerNameFor(declaration.id), {
          signal: options?.signal,
        });
        throw new LocalAiError(
          "LOCAL_AI_FAILED",
          detail !== undefined && detail.length > 0
            ? detail
            : [
                `${declaration.id} container never became healthy and produced no log output (still downloading or starting, or it exited silently)`,
              ],
        );
      }
    } catch (error) {
      reportOperationProgress(options, "failed");
      throw error instanceof LocalAiError
        ? error
        : new LocalAiError(
            "LOCAL_AI_FAILED",
            boundedErrorDetail([error instanceof Error ? error.message : String(error)]),
          );
    }
    reportOperationProgress(options, "succeeded");
    return infoFor(declaration, "loaded", effectiveContext);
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
    await removeContainerFor(modelId, options?.signal);
    // The declaration itself is machine config, not a container: removal stops and deletes
    // only the container, so the model stays declared (unloaded) for a later start. Deleting
    // the install itself (image, and a preset's cached weights) is `uninstall`, below.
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
      return boundedDockerLogLines(result, lines);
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

    async install(request) {
      const declarations = await loadDeclarations();
      const declaration =
        request.modelId === undefined
          ? undefined
          : declarations.find((entry) => entry.id === request.modelId);
      if (request.modelId !== undefined && !declaration) {
        throw new LocalAiError("LOCAL_AI_FAILED");
      }
      // No declaration named (the engine-row Install): pull every declared image that this
      // host can run. A named declaration — or a caller-supplied image — pulls exactly that
      // one; a preset whose vendor this host lacks (with no variant for it) is unsupported
      // here, named or not, so its image is never pulled onto the wrong-vendor machine.
      let images: string[];
      let launchedIds: string[] = [];
      if (request.image !== undefined) {
        images = [request.image];
        launchedIds = declarations
          .filter((entry) => entry.image === request.image)
          .map((entry) => entry.id);
      } else if (declaration !== undefined) {
        const launch = await presetLaunchFor(declaration);
        if (launch?.blocked) throw new LocalAiError("LOCAL_AI_UNSUPPORTED");
        images = [launch?.image ?? declaration.image];
        launchedIds = [declaration.id];
      } else {
        images = [];
        for (const entry of declarations) {
          const launch = await presetLaunchFor(entry);
          if (launch?.blocked) continue;
          images.push(launch?.image ?? entry.image);
          launchedIds.push(entry.id);
        }
      }
      if (images.length === 0) {
        if (declarations.length === 0) throw new LocalAiError("LOCAL_AI_FAILED");
        throw new LocalAiError("LOCAL_AI_UNSUPPORTED");
      }
      request.onProgress?.({ state: "running" });
      try {
        const availability = await runner.available(request.signal);
        await ensureDockerImagesForInstall(
          resolved,
          runner,
          availability,
          images,
          request.runPrivileged,
          request.signal,
        );
      } catch (error) {
        request.onProgress?.({ state: "failed" });
        throw error instanceof LocalAiError ? error : new LocalAiError("LOCAL_AI_DOWNLOAD_FAILED");
      }
      for (const id of launchedIds) pulled.add(id);
      request.onProgress?.({ state: "succeeded" });
      return { status: "installed" as const };
    },

    async uninstall(request) {
      // Deletes the named declaration's install: its container, its cached preset weights
      // (presets only — see deletePresetWeights), and its resolved runtime image. Engine-wide
      // uninstall (every declared image) stays refused as too broad for one owner click, and
      // the vendor block that refuses start/install never refuses uninstall: removing a
      // wrong-vendor image is precisely what deletion is for.
      if (request.modelId === undefined) throw new LocalAiError("LOCAL_AI_UNSUPPORTED");
      const declarations = await loadDeclarations();
      const declaration = declarations.find((entry) => entry.id === request.modelId);
      if (!declaration) throw new LocalAiError("LOCAL_AI_FAILED");
      const launch = await presetLaunchFor(declaration);
      const image = request.image ?? launch?.image ?? declaration.image;
      request.onProgress?.({ state: "running" });
      try {
        await removeContainerFor(declaration.id, request.signal);
        await deletePresetWeights(declaration, declarations);
        const result = await runner.run(["image", "rm", image], { signal: request.signal });
        if (result.exitCode !== 0 && !dockerImageAbsent(result)) {
          throw new LocalAiError(
            dockerFailureCode(result, "LOCAL_AI_FAILED"),
            dockerErrorDetail(result),
          );
        }
      } catch (error) {
        request.onProgress?.({ state: "failed" });
        throw error instanceof LocalAiError ? error : new LocalAiError("LOCAL_AI_FAILED");
      }
      pulled.delete(declaration.id);
      request.onProgress?.({ state: "succeeded" });
      return { status: "uninstalled" as const };
    },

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
