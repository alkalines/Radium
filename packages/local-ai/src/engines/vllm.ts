import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { resolveDeps } from "../defaults.js";
import { boundedErrorDetail, LocalAiError } from "../errors.js";
import { parseReference } from "../reference/resolve.js";
import type {
  EngineAdapter,
  EngineDetection,
  EngineProfile,
  LocalAiDeps,
  ModelInfo,
  OperationOptions,
  PullRequest,
  LocalImportRequest,
} from "../types.js";
import {
  boundedDockerLogLines,
  createDockerRunner,
  detectDockerGpuVendor,
  dockerContainerLogDetail,
  dockerContainerRunning,
  dockerContainerSlug,
  dockerErrorDetail,
  dockerImagePresent,
  dockerFailureCode,
  dockerStatusState,
  ensureDockerImagesForInstall,
  localAiStateDirectory,
  parseServingRequestGauges,
  pollHttpOk,
  reportOperationProgress,
  type DockerContainerInfo,
  type DockerGpuVendor,
  type DockerRunner,
} from "./docker.js";

/*
 * Native vLLM Docker adapter (task 1.3): manages the official vLLM image through the host
 * `docker` binary (argv arrays only, via the shared runner). The image reference and GPU
 * flags are profile fields, not constants — when the profile names no image, the official
 * image for the detected GPU vendor resolves dynamically (CUDA, ROCm, XPU, or Ascend; unknown
 * detection keeps the CUDA default). The OpenAI-compatible port publishes on loopback
 * (`127.0.0.1:<port>:8000`) unless a profile explicitly opts into a non-loopback bind.
 */

const ENGINE_ID = "vllm-docker" as const;
/** CUDA build; also the unknown-vendor default, as before vendor resolution existed. */
const DEFAULT_IMAGE = "vllm/vllm-openai:latest";
const ROCM_IMAGE = "vllm/vllm-openai-rocm:latest";
const XPU_IMAGE = "vllm/vllm-openai-xpu:latest";
/** Ascend's plain tag is its A2-series image; other series override the image in the profile. */
const ASCEND_IMAGE = "quay.io/ascend/vllm-ascend:latest";

/**
 * The official vLLM image for one detected GPU vendor: upstream publishes a floating `latest`
 * per stack (`vllm-openai` CUDA, `vllm-openai-rocm`, `vllm-openai-xpu`, and vLLM-Ascend's Quay
 * image), so no version is pinned here. Unknown detection keeps the CUDA default.
 */
export function vllmImageForVendor(vendor: DockerGpuVendor): string {
  switch (vendor) {
    case "amd":
      return ROCM_IMAGE;
    case "intel":
      return XPU_IMAGE;
    case "ascend":
      return ASCEND_IMAGE;
    default:
      return DEFAULT_IMAGE;
  }
}
const DEFAULT_PORT = 8000;
const CONTAINER_PORT = 8000;
const CONTAINER_PREFIX = "radium-vllm-";
// A cold start pulls the runtime image and downloads weights inside the container first.
const HEALTH_TIMEOUT_MS = 600_000;
const HEALTH_INTERVAL_MS = 500;

/**
 * Machine-local record of the models this adapter pulled/imported/started, keyed by container
 * slug and persisted in the state directory (see `ensureKnownLoaded`): the slug is a
 * deterministic function of the model id, so after a Worker restart the container-derived
 * instance finds its recorded entry — its imported weights directory included — instead of
 * launching with the slug as its model argument.
 */
interface KnownModel {
  /** The model id as callers address it (a hub reference or a served name). */
  modelId: string;
  /** The original hub reference captured at pull time, when it differs from the served slug. */
  reference?: string;
  /** A local weights directory recorded by `importLocal` (bind-mounted read-only at start). */
  weightsDir?: string;
  /** The recorded local path (directory, or file for a single-file import). */
  storePath?: string;
  digest?: string;
  /**
   * Weights memory the engine's own loader measured at the last healthy start (`Model loading
   * took <n> GiB`), when it exceeds or differs from the download size — custom-code loaders
   * can materialize far more than the files on disk. Reported as the model's size so later
   * fits size from the real footprint.
   */
  measuredWeightsBytes?: number;
  /**
   * Engine-measured non-KV footprint (consumed weights + runtime, peak activations, and
   * graph memory) from the last start's profiling line when it printed one, else the loader
   * measurement above. Sizes later fits at the measured total.
   */
  measuredFootprintBytes?: number;
  contextLength?: number;
  /** Configured concurrent-sequence capacity from the profile that started this model. */
  maxNumSeqs?: number;
}

/** The bind mounts and `--model` argument one start resolves its weights source to. */
interface ModelMount {
  mounts: string[];
  modelArg: string;
}

/** Persisted known-models file name inside the machine-local state directory. */
const KNOWN_MODELS_FILE = "vllm-models.json";

/** Narrow an untrusted persisted entry to a string-keyed record for field-wise validation. */
function recordOfKnown(entry: unknown): Record<string, unknown> | null {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
  return Object.fromEntries(Object.entries(entry));
}

/** One persisted known-model field: a non-blank bounded string, or `undefined` when absent/invalid. */
function knownStringField(record: Record<string, unknown>, field: string): string | undefined {
  const value = record[field];
  return typeof value === "string" && value.trim().length > 0 && value.length <= 1024
    ? value
    : undefined;
}

/** Validate the persisted known-models array; invalid entries are dropped, never thrown. */
function parseKnownModels(value: unknown): KnownModel[] {
  if (!Array.isArray(value)) return [];
  const models: KnownModel[] = [];
  for (const entry of value) {
    const record = recordOfKnown(entry);
    if (record === null) continue;
    const modelId = knownStringField(record, "modelId");
    if (modelId === undefined) continue;
    const model: KnownModel = { modelId };
    for (const field of ["reference", "weightsDir", "storePath", "digest"] as const) {
      const fieldValue = knownStringField(record, field);
      if (fieldValue !== undefined) model[field] = fieldValue;
    }
    for (const field of ["contextLength", "maxNumSeqs"] as const) {
      const fieldValue = record[field];
      if (typeof fieldValue === "number" && Number.isInteger(fieldValue) && fieldValue > 0) {
        model[field] = fieldValue;
      }
    }
    const measured = record.measuredWeightsBytes;
    if (typeof measured === "number" && Number.isFinite(measured) && measured > 0) {
      model.measuredWeightsBytes = Math.round(measured);
    }
    const footprint = record.measuredFootprintBytes;
    if (typeof footprint === "number" && Number.isFinite(footprint) && footprint > 0) {
      model.measuredFootprintBytes = Math.round(footprint);
    }
    models.push(model);
  }
  return models;
}

/**
 * The measurements vLLM's own startup log reports, searched over the container's full log
 * (the loading line sits near its start, before compilation/graph/warmup output can scroll
 * it out of any tail): the loader's `Model loading took <n> GiB` weights figure, and the
 * profiling line's consumed + peak-activation + graph-memory sum when memory profiling ran
 * (it is skipped when an explicit KV cache size is passed). The footprint falls back to the
 * loader figure when no profiling line printed. Last match in the log wins. The profiling
 * line comes in two wordings across builds (consumed-memory three-term on current builds,
 * weight/non-torch as separate terms on older ones); both sum the same disjoint parts.
 */
function measuredFromLogText(text: string): {
  weightsBytes?: number;
  footprintBytes?: number;
} {
  let weightsBytes: number | undefined;
  for (const match of text.matchAll(/Model loading took ([\d.]+) GiB/g)) {
    const gib = Number(match[1]);
    if (Number.isFinite(gib) && gib > 0) weightsBytes = Math.round(gib * 1024 ** 3);
  }
  let profiledBytes: number | undefined;
  let profiledIndex = -1;
  const usageThreeTerm =
    /Actual usage is ([\d.]+) GiB for consumed memory \(weights \+ non-torch\), ([\d.]+) GiB for peak activation, and ([\d.]+) GiB for CUDAGraph memory/g;
  for (const match of text.matchAll(usageThreeTerm)) {
    const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
    if (
      match.index !== undefined &&
      match.index >= profiledIndex &&
      parts.every((part) => Number.isFinite(part) && part >= 0)
    ) {
      profiledIndex = match.index;
      profiledBytes = Math.round(parts.reduce((sum, part) => sum + part, 0) * 1024 ** 3);
    }
  }
  const usageFourTerm =
    /Actual usage is ([\d.]+) GiB for weight, ([\d.]+) GiB for peak activation, ([\d.]+) GiB for non-torch memory, and ([\d.]+) GiB for CUDAGraph memory/g;
  for (const match of text.matchAll(usageFourTerm)) {
    const parts = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])];
    if (
      match.index !== undefined &&
      match.index >= profiledIndex &&
      parts.every((part) => Number.isFinite(part) && part >= 0)
    ) {
      profiledIndex = match.index;
      profiledBytes = Math.round(parts.reduce((sum, part) => sum + part, 0) * 1024 ** 3);
    }
  }
  return { weightsBytes, footprintBytes: profiledBytes ?? weightsBytes };
}

/**
 * The `--kv-cache-dtype` argument for a saved profile value: the `fp16`/`bf16` spellings saved
 * by earlier builds canonicalize to the `float16`/`bfloat16` names current vLLM enumerates
 * (the same dtypes, respelled). Every other value passes through verbatim for the engine to
 * accept or refuse.
 */
function kvCacheDtypeArg(value: string): string {
  const trimmed = value.trim();
  const lowered = trimmed.toLowerCase();
  if (lowered === "fp16") return "float16";
  if (lowered === "bf16") return "bfloat16";
  return trimmed;
}

/**
 * The `--model` argument for a hub reference the container must download itself: the parsed
 * `<owner>/<repo>` (with `@revision` when the reference carried one), never a host/tag form
 * like `huggingface.co/<owner>/<repo>:latest` and never a container slug. Local paths and
 * any other reference shape pass through verbatim.
 */
function hubModelArg(reference: string): string {
  const parsed = parseReference(reference);
  if (parsed.source === "huggingface" && parsed.repo !== undefined) {
    return parsed.revision !== undefined ? `${parsed.repo}@${parsed.revision}` : parsed.repo;
  }
  if (parsed.source === "engine-tag" && parsed.repo !== undefined && parsed.repo.includes("/")) {
    return parsed.repo;
  }
  return reference;
}

/**
 * Whether a start has no weights source at all behind a hub-derived container slug
 * (`hf-co-…` / `huggingface-co-…` — the form a restarted session lists a Docker instance by
 * when no entry was recorded for it, and never a hub repository, which carries an
 * owner/repo slash): no recorded entry and no store root stand behind the id.
 */
function isUnrecordedHubSlug(
  existing: KnownModel | undefined,
  hasStoreRoot: boolean,
  modelId: string,
): boolean {
  const hubSlug =
    (modelId.startsWith("hf-co-") || modelId.startsWith("huggingface-co-")) &&
    dockerContainerSlug(modelId) === modelId;
  return existing === undefined && !hasStoreRoot && hubSlug;
}

/** The loopback publish host for a profile: loopback unless an explicit non-loopback opt-in. */
function publishHostFor(
  profile: Extract<EngineProfile, { engine: "vllm-docker" }> | undefined,
): string {
  const host = profile?.bindHost?.trim();
  if (!host) return "127.0.0.1";
  const lower = host.toLowerCase();
  const loopback =
    lower === "localhost" || lower === "::1" || lower === "[::1]" || lower.startsWith("127.");
  if (loopback) return "127.0.0.1";
  // A non-loopback bind reaches the publish only behind the profile's explicit opt-in;
  // otherwise the adapter stays on loopback rather than exposing an unauthenticated server.
  return profile?.nonLoopbackOptIn === true ? host : "127.0.0.1";
}

/** The port named by an endpoints-override URL, when it carries a usable one. */
function portFromUrl(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  try {
    const port = Number(new URL(raw).port);
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
  } catch {
    return undefined;
  }
}

/** Create the native vLLM Docker adapter; all host access goes through the injected deps. */
export function createVllmAdapter(deps: LocalAiDeps): EngineAdapter {
  const resolved = resolveDeps(deps);
  const runner: DockerRunner = createDockerRunner(resolved);
  const fetchFn = resolved.fetch;
  const known = new Map<string, KnownModel>();
  const started = new Set<string>();
  const rawOverride = resolved.endpoints?.[ENGINE_ID];
  const trimmedOverride = rawOverride?.replace(/\/+$/, "");
  const endpointOverride =
    trimmedOverride && trimmedOverride.length > 0 ? trimmedOverride : undefined;
  const overridePort = portFromUrl(endpointOverride);

  function containerNameFor(modelId: string): string {
    return `${CONTAINER_PREFIX}${dockerContainerSlug(modelId)}`;
  }

  function weightsRoot(): string {
    const envRoot = resolved.env?.VLLM_WEIGHTS_DIR?.trim();
    if (envRoot) return envRoot;
    return join(localAiStateDirectory(resolved), "vllm-weights");
  }

  let knownLoaded = false;

  /**
   * Load persisted known models once, lazily: an absent, unreadable, or malformed file simply
   * starts the session empty (the pre-persistence containers then list by slug, as before),
   * and entries this session already recorded win over the file.
   */
  async function ensureKnownLoaded(): Promise<void> {
    if (knownLoaded) return;
    knownLoaded = true;
    try {
      const text = await readFile(join(localAiStateDirectory(resolved), KNOWN_MODELS_FILE), "utf8");
      for (const entry of parseKnownModels(JSON.parse(text) as unknown)) {
        const slug = dockerContainerSlug(entry.modelId);
        if (!known.has(slug)) known.set(slug, entry);
      }
    } catch {
      // No persisted record on this machine (yet): session knowledge starts empty.
    }
  }

  /**
   * Drop a recorded local weights location that no longer exists (its store moved or was
   * deleted while this Worker was down), so a start falls back to the hub reference instead
   * of mounting a dead path. The deletion reaches disk on the start's own persist.
   */
  async function pruneVanishedLocalWeights(existing: KnownModel | undefined): Promise<void> {
    if (existing?.weightsDir !== undefined) {
      const stats = await stat(existing.weightsDir).catch(() => undefined);
      if (!stats?.isDirectory()) delete existing.weightsDir;
    }
    if (existing?.storePath !== undefined) {
      const stats = await stat(existing.storePath).catch(() => undefined);
      if (stats === undefined) delete existing.storePath;
    }
  }

  /** Persist known models best-effort (atomic replace); a failed save never fails the operation. */
  async function persistKnown(): Promise<void> {
    try {
      const directory = localAiStateDirectory(resolved);
      await mkdir(directory, { recursive: true });
      const target = join(directory, KNOWN_MODELS_FILE);
      const temporary = `${target}.tmp`;
      await writeFile(temporary, `${JSON.stringify([...known.values()], null, 2)}\n`);
      await rename(temporary, target);
    } catch {
      // The in-memory record still serves this session; the next mutation retries the save.
    }
  }

  /**
   * The runtime image for one operation: the caller's named image when there is one (a profile
   * image always wins), else the official image for the detected GPU vendor.
   */
  async function resolveImage(namedImage?: string): Promise<string> {
    const named = namedImage?.trim();
    if (named) return named;
    return vllmImageForVendor(await detectDockerGpuVendor(resolved));
  }

  /**
   * Health URLs for a published port: `/health` first, then `/v1/models`. An endpoints
   * override (tests point it at a stub server) replaces the base; an override already ending
   * in `/v1` keeps its shape instead of doubling the suffix.
   */
  function healthUrls(port: number): string[] {
    if (endpointOverride) {
      if (endpointOverride.endsWith("/v1")) {
        const origin = endpointOverride.slice(0, -"/v1".length);
        return [`${origin}/health`, `${endpointOverride}/models`];
      }
      return [`${endpointOverride}/health`, `${endpointOverride}/v1/models`];
    }
    return [`http://127.0.0.1:${port}/health`, `http://127.0.0.1:${port}/v1/models`];
  }

  /** The `/metrics` URL for the published server (an override replaces the base, as in health). */
  function metricsUrl(): string {
    if (endpointOverride) {
      if (endpointOverride.endsWith("/v1")) {
        return `${endpointOverride.slice(0, -"/v1".length)}/metrics`;
      }
      return `${endpointOverride}/metrics`;
    }
    return `http://127.0.0.1:${overridePort ?? DEFAULT_PORT}/metrics`;
  }

  /**
   * Best-effort live request counts from the server's Prometheus gauges. Any failure (no metrics
   * route, `--disable-log-stats`, timeout) reads as unknown — counts stay absent, never zero.
   */
  async function fetchServingGauges(signal?: AbortSignal) {
    try {
      const response = await fetchFn(metricsUrl(), {
        signal: signal ?? AbortSignal.timeout(2_000),
      });
      if (!response.ok) return undefined;
      return parseServingRequestGauges(await response.text());
    } catch {
      return undefined;
    }
  }

  function infoForKnown(entry: KnownModel): ModelInfo {
    const info: ModelInfo = {
      engine: ENGINE_ID,
      modelId: entry.modelId,
      capabilities: ["chat"],
      capabilitiesKnown: true,
      state: "unloaded",
    };
    const storePath = entry.weightsDir ?? entry.storePath;
    if (storePath !== undefined) info.storePath = storePath;
    if (entry.digest !== undefined) info.digest = entry.digest;
    if (entry.contextLength !== undefined) info.contextLength = entry.contextLength;
    if (entry.maxNumSeqs !== undefined) info.maxConcurrent = entry.maxNumSeqs;
    if (entry.measuredWeightsBytes !== undefined) info.sizeBytes = entry.measuredWeightsBytes;
    if (entry.measuredFootprintBytes !== undefined) {
      info.measuredFootprintBytes = entry.measuredFootprintBytes;
    }
    return info;
  }

  function infoForContainer(container: DockerContainerInfo): ModelInfo {
    const slug = container.name.slice(CONTAINER_PREFIX.length);
    const entry = known.get(slug);
    const modelId = entry?.modelId ?? slug;
    const state = dockerStatusState(container.status);
    const info: ModelInfo = {
      engine: ENGINE_ID,
      modelId,
      capabilities: ["chat"],
      capabilitiesKnown: true,
      state,
    };
    if (entry?.contextLength !== undefined) info.contextLength = entry.contextLength;
    if (entry?.maxNumSeqs !== undefined) info.maxConcurrent = entry.maxNumSeqs;
    if (entry?.measuredWeightsBytes !== undefined) {
      info.sizeBytes = entry.measuredWeightsBytes;
    }
    if (entry?.measuredFootprintBytes !== undefined) {
      info.measuredFootprintBytes = entry.measuredFootprintBytes;
    }
    const storePath = entry?.weightsDir ?? entry?.storePath;
    if (storePath !== undefined) info.storePath = storePath;
    if (entry?.digest !== undefined) info.digest = entry.digest;
    if (state === "loaded") {
      info.endpoint = {
        url: `http://127.0.0.1:${overridePort ?? DEFAULT_PORT}/v1`,
        kind: "openai-compatible",
        upstreamModelId: modelId,
        ...(entry?.contextLength !== undefined ? { contextLength: entry.contextLength } : {}),
      };
    }
    return info;
  }

  /**
   * GPU argv for a profile: verbatim gpuFlags when set, else the generic `--gpus=all` request
   * the shared runner resolves for the detected vendor. A launch with no GPU request starts
   * device-less and the vendor GPU images die inside the engine ("failed to infer device
   * type"), so every plain launch asks for the GPU — including a single-GPU one, whose
   * tensor/pipeline size of one still needs a visible device. The one no-GPU path is an
   * explicit `cpu`/`none` device, for a CPU image the owner named themselves.
   */
  function gpuArgsFor(
    profile: Extract<EngineProfile, { engine: "vllm-docker" }> | undefined,
  ): string[] {
    if (profile?.gpuFlags && profile.gpuFlags.length > 0) return [...profile.gpuFlags];
    const device = profile?.device?.trim().toLowerCase();
    if (device === "cpu" || device === "none") return [];
    return ["--gpus=all"];
  }

  /** Resolve the weights mount and model argument for one start (priority in `runArgsFor`). */
  function weightsMountFor(
    reference: string,
    profile: Extract<EngineProfile, { engine: "vllm-docker" }> | undefined,
    existing: KnownModel | undefined,
  ): ModelMount {
    if (existing?.weightsDir) {
      return { mounts: [`${existing.weightsDir}:/weights:ro`], modelArg: "/weights" };
    }
    if (existing?.storePath) {
      return {
        mounts: [`${dirname(existing.storePath)}:/weights:ro`],
        modelArg: `/weights/${basename(existing.storePath)}`,
      };
    }
    if (profile?.storeRoot) {
      const pathLike =
        reference.startsWith("/") ||
        reference.startsWith("./") ||
        reference.startsWith("../") ||
        reference.includes("/");
      const served = pathLike ? hubModelArg(reference) : reference;
      return {
        mounts: [`${profile.storeRoot}:/models:ro`],
        modelArg: pathLike ? `/models/${served.replace(/^\/+/, "")}` : served,
      };
    }
    return { mounts: [], modelArg: hubModelArg(reference) };
  }

  /** The loaded ModelInfo a successful start reports, with its loopback endpoint. */
  function loadedInfoFor(
    modelId: string,
    port: number,
    profile: Extract<EngineProfile, { engine: "vllm-docker" }> | undefined,
    entry: KnownModel,
  ): ModelInfo {
    const contextLength = profile?.contextLength ?? entry.contextLength;
    const info: ModelInfo = {
      engine: ENGINE_ID,
      modelId,
      capabilities: ["chat"],
      capabilitiesKnown: true,
      state: "loaded",
      endpoint: {
        url: `http://127.0.0.1:${port}/v1`,
        kind: "openai-compatible",
        upstreamModelId: modelId,
        ...(contextLength !== undefined ? { contextLength } : {}),
      },
    };
    if (contextLength !== undefined) info.contextLength = contextLength;
    if (entry.measuredWeightsBytes !== undefined) info.sizeBytes = entry.measuredWeightsBytes;
    if (entry.measuredFootprintBytes !== undefined) {
      info.measuredFootprintBytes = entry.measuredFootprintBytes;
    }
    if (profile?.storeRoot !== undefined) info.storeRoot = profile.storeRoot;
    const storePath = entry.weightsDir ?? entry.storePath;
    if (storePath !== undefined) info.storePath = storePath;
    return info;
  }

  /**
   * One best-effort measurement read of a start's full container log: records whatever the
   * engine printed about its loaded size (the loader line, and the profiling line when it
   * ran) onto the known-model entry and persists it, so later fits size from the real
   * footprint after restarts too. Runs once per start conclusion — healthy or failed,
   * because a load that fails on a budget below its real size printed the loader line
   * before dying; a missing line or failed read keeps any prior measurement and records
   * nothing. Returns whether a measurement landed.
   */
  async function measureStartLogs(
    entry: KnownModel,
    slug: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const measuredLogs = await runner
      .run(["logs", `${CONTAINER_PREFIX}${slug}`], { signal })
      .catch(() => undefined);
    if (measuredLogs === undefined) return false;
    const measured = measuredFromLogText(`${measuredLogs.stdout}\n${measuredLogs.stderr}`);
    if (measured.weightsBytes === undefined && measured.footprintBytes === undefined) {
      return false;
    }
    if (measured.weightsBytes !== undefined) {
      entry.measuredWeightsBytes = measured.weightsBytes;
    }
    if (measured.footprintBytes !== undefined) {
      entry.measuredFootprintBytes = measured.footprintBytes;
    }
    known.set(slug, entry);
    await persistKnown();
    return true;
  }

  /**
   * Translate a start's profile and session-known model state into the `docker run` argv
   * (arguments after `docker run`; the runner prepends `run`). GPU flags are appended
   * verbatim, each profile entry as ONE argv token (use the `=` form, e.g. `--gpus=all`, or
   * separate entries `--gpus`, `all` — never a shell string); with no gpuFlags, every launch
   * adds `--gpus=all` (the runner resolves it per vendor) unless the profile device is
   * explicitly `cpu`/`none`. Saved distribution fields append their vLLM launch flags
   * after the managed serving flags. Weights
   * source, in priority order: an imported weights dir mounts read-only at /weights and
   * serves from there; else a profile storeRoot mounts at /models and a path-like reference
   * (contains a separator, e.g. `org/model` as laid out under the store root) serves from
   * /models/<reference>, while a bare name passes through as a hub reference; with neither,
   * the reference itself is the model argument.
   */
  async function runArgsFor(
    modelId: string,
    port: number,
    profile: Extract<EngineProfile, { engine: "vllm-docker" }> | undefined,
    existing: KnownModel | undefined,
  ): Promise<string[]> {
    const image = await resolveImage(profile?.image);
    const reference = existing?.reference ?? modelId;
    const gpuArgs = gpuArgsFor(profile);
    const { mounts, modelArg } = weightsMountFor(reference, profile, existing);
    const args: string[] = [
      "-d",
      "--name",
      containerNameFor(modelId),
      "-p",
      `${publishHostFor(profile)}:${port}:${CONTAINER_PORT}`,
      ...gpuArgs,
      ...mounts.flatMap((mount) => ["-v", mount]),
      image,
      "--model",
      modelArg,
      "--served-model-name",
      modelId,
    ];
    if (profile?.contextLength !== undefined) {
      args.push("--max-model-len", String(profile.contextLength));
    }
    if (profile?.kvCacheDtype) {
      args.push("--kv-cache-dtype", kvCacheDtypeArg(profile.kvCacheDtype));
    }
    if (profile?.maxNumSeqs !== undefined) {
      args.push("--max-num-seqs", String(profile.maxNumSeqs));
    }
    // Distribution and memory-fraction flags: appended only when the saved profile sets them,
    // so an unset distribution launches exactly as the single-GPU default did before.
    if (profile?.tensorParallelSize !== undefined) {
      args.push("--tensor-parallel-size", String(profile.tensorParallelSize));
    }
    if (profile?.pipelineParallelSize !== undefined) {
      args.push("--pipeline-parallel-size", String(profile.pipelineParallelSize));
    }
    // An explicit KV cache size overrides utilization sizing upstream, so the utilization
    // flag is omitted when one is saved rather than passed as a dead second signal.
    if (profile?.kvCacheMemoryBytes !== undefined) {
      args.push(`--kv-cache-memory-bytes=${profile.kvCacheMemoryBytes}`);
    } else if (profile?.gpuMemoryUtilization !== undefined) {
      args.push("--gpu-memory-utilization", String(profile.gpuMemoryUtilization));
    }
    // Custom-code execution is the owner's deliberate per-model choice (confirmed in the load
    // dialog); unset/false launches exactly as before, without the flag.
    if (profile?.trustRemoteCode === true) args.push("--trust-remote-code");
    // Classic KV sizing is the Radium default: the extensible cache's fixed post-warmup
    // margin can leave a tight GPU with zero KV blocks at any utilization, which the fit
    // meter (budget-minus-footprint arithmetic) cannot predict. Only an explicit saved
    // `false` keeps the engine's growable cache; absent (older profiles) reads as disabled.
    if (profile?.disableExtensibleKvCache !== false) {
      args.push("--no-enable-extensible-kv-cache");
    }
    // Eager execution is opt-in only: unset/false keeps compiled graphs, `true` skips
    // compilation/capture for models whose capture misbehaves.
    if (profile?.enforceEager === true) args.push("--enforce-eager");
    // Reasoning separation is opt-in only: a saved parser name splits thinking from the
    // answer into separate response fields; unset launches exactly as before (thinking
    // inline), because a parser on a non-reasoning model can swallow its whole output.
    if (profile?.reasoningParser) args.push("--reasoning-parser", profile.reasoningParser);
    // Structured tool calls likewise: vLLM loads a tool parser only alongside auto tool
    // choice, so a saved name passes both flags; unset adds neither.
    if (profile?.toolCallParser) {
      args.push("--enable-auto-tool-choice", "--tool-call-parser", profile.toolCallParser);
    }
    // Recipe-specific flags (logits processors, ...) come last so they win.
    if (profile?.extraArgs) args.push(...profile.extraArgs);
    return args;
  }

  async function detect(signal?: AbortSignal): Promise<EngineDetection> {
    try {
      await ensureKnownLoaded();
      const availability = await runner.available(signal);
      if (!availability.ok) {
        return {
          engine: ENGINE_ID,
          available: false,
          reason: availability.permissionDenied ? "docker-permission-denied" : "docker-unavailable",
          unloadSupport: "stop-mapped",
          storeRoot: weightsRoot(),
        };
      }
      // Available means the engine is actually here — image pulled, container present, or a
      // model this session pulled/started — not merely that Docker could pull it on Install.
      const containers = await runner.listContainers(CONTAINER_PREFIX, { signal }).catch(() => []);
      const present =
        containers.length > 0 ||
        known.size > 0 ||
        (await dockerImagePresent(runner, await resolveImage(), { signal }));
      if (!present) {
        return {
          engine: ENGINE_ID,
          available: false,
          reason: "not-installed",
          unloadSupport: "stop-mapped",
          storeRoot: weightsRoot(),
        };
      }
      const detection: EngineDetection = {
        engine: ENGINE_ID,
        available: true,
        unloadSupport: "stop-mapped",
        storeRoot: weightsRoot(),
      };
      if (availability.version !== undefined) detection.version = availability.version;
      return detection;
    } catch {
      // Detection never throws: a broken probe is reported, not raised into the Worker report.
      return {
        engine: ENGINE_ID,
        available: false,
        reason: "docker-unavailable",
        unloadSupport: "stop-mapped",
      };
    }
  }

  async function list(signal?: AbortSignal): Promise<ModelInfo[]> {
    await ensureKnownLoaded();
    let containers: DockerContainerInfo[] = [];
    try {
      containers = await runner.listContainers(CONTAINER_PREFIX, { signal });
    } catch {
      // Docker unavailable/unreachable: the catalogue falls back to session-known models.
      containers = [];
    }
    const models: ModelInfo[] = [];
    const seen = new Set<string>();
    for (const container of containers) {
      seen.add(container.name.slice(CONTAINER_PREFIX.length));
      models.push(infoForContainer(container));
    }
    for (const [slug, entry] of known) {
      if (!seen.has(slug)) models.push(infoForKnown(entry));
    }
    // One published server serves our containers, so one metrics read fills every loaded model.
    const loaded = models.filter((model) => model.state === "loaded");
    if (loaded.length > 0) {
      const gauges = await fetchServingGauges(signal);
      if (gauges !== undefined) {
        for (const model of loaded) {
          if (gauges.active !== undefined) model.activeRequests = gauges.active;
          if (gauges.waiting !== undefined) model.waitingRequests = gauges.waiting;
        }
      }
    }
    return models;
  }

  async function inspect(modelId: string, signal?: AbortSignal): Promise<ModelInfo | null> {
    const models = await list(signal);
    const wanted = dockerContainerSlug(modelId);
    return (
      models.find(
        (model) => model.modelId === modelId || dockerContainerSlug(model.modelId) === wanted,
      ) ?? null
    );
  }

  async function pull(request: PullRequest): Promise<ModelInfo> {
    const modelId = request.reference;
    if (modelId.trim().length === 0) {
      request.onProgress?.({ state: "failed" });
      throw new LocalAiError("LOCAL_AI_FAILED");
    }
    request.onProgress?.({ state: "running" });
    try {
      // vLLM downloads weights from the hub at container start; pull() only ensures the
      // runtime image is present (the caller's image when named, else the detected vendor's
      // official image), then records the expectation as an unloaded model whose served name
      // is the reference (its container name derives from the slug).
      const result = await runner.pullImage(await resolveImage(request.image), {
        signal: request.signal,
      });
      if (result.exitCode !== 0) {
        throw new LocalAiError(
          dockerFailureCode(result, "LOCAL_AI_DOWNLOAD_FAILED"),
          dockerErrorDetail(result),
        );
      }
    } catch (error) {
      request.onProgress?.({ state: "failed" });
      throw error instanceof LocalAiError ? error : new LocalAiError("LOCAL_AI_DOWNLOAD_FAILED");
    }
    await ensureKnownLoaded();
    const slug = dockerContainerSlug(modelId);
    const entry: KnownModel = known.get(slug) ?? { modelId };
    entry.modelId = modelId;
    entry.reference = modelId;
    if (request.contextLength !== undefined) entry.contextLength = request.contextLength;
    known.set(slug, entry);
    await persistKnown();
    request.onProgress?.({ state: "succeeded" });
    const info = infoForKnown(entry);
    if (request.storeRoot !== undefined) info.storeRoot = request.storeRoot;
    return info;
  }

  async function start(
    modelId: string | undefined,
    options?: OperationOptions,
  ): Promise<ModelInfo | null> {
    if (modelId === undefined || modelId.trim().length === 0) {
      reportOperationProgress(options, "failed");
      throw new LocalAiError("LOCAL_AI_UNSUPPORTED");
    }
    const profile = options?.profile?.engine === ENGINE_ID ? options.profile : undefined;
    const port = profile?.bindPort ?? overridePort ?? DEFAULT_PORT;
    await ensureKnownLoaded();
    const slug = dockerContainerSlug(modelId);
    const existing = known.get(slug);
    await pruneVanishedLocalWeights(existing);
    if (isUnrecordedHubSlug(existing, profile?.storeRoot !== undefined, modelId)) {
      // No recorded reference or local directory stands behind this slug (an instance from
      // before known models were persisted): refuse here with the remedy, rather than
      // launching a container that dies resolving the slug as a hub repository.
      reportOperationProgress(options, "failed");
      throw new LocalAiError("LOCAL_AI_FAILED", [
        `${modelId} has no recorded repository or local weights on this Worker (it is a container-derived slug from before model records were kept): remove this vLLM (Docker) instance and load the model again so its weights import or download by repository id`,
      ]);
    }
    reportOperationProgress(options, "running");
    try {
      const args = await runArgsFor(modelId, port, profile, existing);
      const result = await runner.runContainer(args, { signal: options?.signal });
      if (result.exitCode !== 0) {
        const detail = dockerErrorDetail(result);
        throw new LocalAiError(
          dockerFailureCode(result, "LOCAL_AI_FAILED"),
          detail.length > 0
            ? detail
            : [`docker run for ${modelId} failed (exit ${result.exitCode}) and printed no output`],
        );
      }
      const healthy = await pollHttpOk(fetchFn, healthUrls(port), {
        signal: options?.signal,
        now: resolved.now,
        timeoutMs: HEALTH_TIMEOUT_MS,
        intervalMs: HEALTH_INTERVAL_MS,
        stillRunning: () =>
          dockerContainerRunning(runner, containerNameFor(modelId), {
            signal: options?.signal,
          }),
      });
      if (!healthy) {
        // The container never answered (it died at startup, or is still loading past the
        // deadline): its own logs are the explanation, so attach the bounded tail.
        const detail = await dockerContainerLogDetail(runner, containerNameFor(modelId), {
          signal: options?.signal,
        });
        throw new LocalAiError(
          "LOCAL_AI_FAILED",
          detail !== undefined && detail.length > 0
            ? detail
            : [
                `${modelId} container never became healthy and produced no log output (still downloading or starting, or it exited silently)`,
              ],
        );
      }
    } catch (error) {
      // The loader prints its measured size before profiling/KV allocation, so a load that
      // failed on a budget below its real footprint still has the number in its log: record
      // it before reporting, so the next fit sizes from reality instead of failing the
      // same way again. Best effort only — the failure below is reported unchanged.
      const failedEntry: KnownModel = known.get(slug) ?? { modelId };
      failedEntry.modelId = modelId;
      if (profile?.contextLength !== undefined) {
        failedEntry.contextLength = profile.contextLength;
      }
      await measureStartLogs(failedEntry, slug, options?.signal);
      reportOperationProgress(options, "failed");
      throw error instanceof LocalAiError
        ? error
        : new LocalAiError(
            "LOCAL_AI_FAILED",
            boundedErrorDetail([error instanceof Error ? error.message : String(error)]),
          );
    }
    const entry: KnownModel = known.get(slug) ?? { modelId };
    entry.modelId = modelId;
    if (profile?.contextLength !== undefined) entry.contextLength = profile.contextLength;
    entry.maxNumSeqs = profile?.maxNumSeqs;
    // Measure once per healthy start, over the full log: the loader line sits near its
    // start and a tail read loses it under later boot output.
    await measureStartLogs(entry, slug, options?.signal);
    known.set(slug, entry);
    await persistKnown();
    started.add(slug);
    reportOperationProgress(options, "succeeded");
    return loadedInfoFor(modelId, port, profile, entry);
  }

  async function stop(
    modelId: string | undefined,
    options?: OperationOptions,
  ): Promise<ModelInfo | null> {
    if (modelId === undefined) {
      // No model named: stop only the containers this session started, best effort.
      for (const slug of started) {
        try {
          await runner.stopContainer(`${CONTAINER_PREFIX}${slug}`, { signal: options?.signal });
        } catch {
          // Shutdown is best-effort per container; one failure must not strand the rest.
        }
        started.delete(slug);
      }
      return null;
    }
    const slug = dockerContainerSlug(modelId);
    const profile = options?.profile?.engine === ENGINE_ID ? options.profile : undefined;
    reportOperationProgress(options, "running");
    try {
      // A non-zero `docker stop` (already stopped/absent) still leaves the model stopped,
      // so the exit code is tolerated; a missing docker binary throws before that point.
      await runner.stopContainer(containerNameFor(modelId), { signal: options?.signal });
    } catch (error) {
      reportOperationProgress(options, "failed");
      throw error instanceof LocalAiError ? error : new LocalAiError("LOCAL_AI_FAILED");
    }
    started.delete(slug);
    await ensureKnownLoaded();
    const entry: KnownModel = known.get(slug) ?? { modelId };
    entry.modelId = modelId;
    if (profile?.contextLength !== undefined) entry.contextLength = profile.contextLength;
    known.set(slug, entry);
    await persistKnown();
    reportOperationProgress(options, "succeeded");
    const info = infoForKnown(entry);
    info.state = "stopped";
    return info;
  }

  async function remove(modelId: string, options?: OperationOptions): Promise<void> {
    await ensureKnownLoaded();
    const slug = dockerContainerSlug(modelId);
    const name = containerNameFor(modelId);
    try {
      await runner.stopContainer(name, { signal: options?.signal });
    } catch (error) {
      if (error instanceof LocalAiError && error.code === "LOCAL_AI_ENGINE_UNAVAILABLE") {
        throw error;
      }
      // Absent container: nothing to stop, removal below still runs.
    }
    // Non-zero stop/rm exits mean the container was already absent; both are tolerated.
    // A missing docker binary has already thrown above as engine-unavailable.
    await runner.removeContainer(name, { signal: options?.signal });
    started.delete(slug);
    known.delete(slug);
    await persistKnown();
  }

  async function health(signal?: AbortSignal): Promise<boolean> {
    return pollHttpOk(fetchFn, healthUrls(overridePort ?? DEFAULT_PORT), {
      signal,
      now: resolved.now,
      timeoutMs: 0,
      intervalMs: HEALTH_INTERVAL_MS,
    });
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

  async function importLocal(request: LocalImportRequest): Promise<ModelInfo> {
    const sourcePath = request.sourceDir ?? request.sourceFile;
    if (sourcePath === undefined) throw new LocalAiError("LOCAL_AI_FAILED");
    let derived = basename(sourcePath);
    if (request.sourceDir === undefined && derived.toLowerCase().endsWith(".gguf")) {
      derived = derived.slice(0, -".gguf".length);
    }
    const modelId = request.modelId ?? derived;
    const slug = dockerContainerSlug(modelId);
    // Bind-mount semantics: record the source as this model's weights dir and copy nothing.
    // Added bytes are measured by the manager (before/after store sizes), never assumed here.
    const entry: KnownModel = {
      modelId,
      storePath: sourcePath,
      ...(request.sourceDir !== undefined ? { weightsDir: request.sourceDir } : {}),
      ...(request.digest ? { digest: request.digest } : {}),
    };
    await ensureKnownLoaded();
    known.set(slug, entry);
    await persistKnown();
    return infoForKnown(entry);
  }

  async function close(): Promise<void> {
    // Containers are docker-managed and outlive this process, but the ones this session
    // started are owned here: stop them best-effort so shutdown frees their memory/VRAM.
    for (const slug of started) {
      try {
        await runner.stopContainer(`${CONTAINER_PREFIX}${slug}`);
      } catch {
        // Best effort: a missing docker binary at shutdown must not mask the shutdown.
      }
      started.delete(slug);
    }
  }

  return {
    id: ENGINE_ID,

    detect,

    capabilityMatrix() {
      return {
        engine: ENGINE_ID,
        formats: ["safetensors", "safetensors-awq", "safetensors-gptq", "safetensors-fp8"],
        unloadSupport: "stop-mapped",
      };
    },

    list,
    inspect,

    async install(request) {
      const image = await resolveImage(request.image);
      request.onProgress?.({ state: "running" });
      try {
        const availability = await runner.available(request.signal);
        await ensureDockerImagesForInstall(
          resolved,
          runner,
          availability,
          [image],
          request.runPrivileged,
          request.signal,
        );
      } catch (error) {
        request.onProgress?.({ state: "failed" });
        throw error instanceof LocalAiError ? error : new LocalAiError("LOCAL_AI_DOWNLOAD_FAILED");
      }
      request.onProgress?.({ state: "succeeded" });
      return { status: "installed" as const };
    },

    async uninstall(request) {
      // Removes only this engine's runtime image; model weights (bind-mounted dirs, hub cache)
      // are never touched. An image still referenced by a container refuses honestly.
      const image = await resolveImage(request.image);
      request.onProgress?.({ state: "running" });
      try {
        const result = await runner.run(["image", "rm", image], { signal: request.signal });
        if (result.exitCode !== 0) {
          throw new LocalAiError(
            dockerFailureCode(result, "LOCAL_AI_FAILED"),
            dockerErrorDetail(result),
          );
        }
      } catch (error) {
        request.onProgress?.({ state: "failed" });
        throw error instanceof LocalAiError ? error : new LocalAiError("LOCAL_AI_FAILED");
      }
      request.onProgress?.({ state: "succeeded" });
      return { status: "uninstalled" as const };
    },

    pull,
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
      return { engine: ENGINE_ID, root: weightsRoot(), relocatable: true };
    },

    importLocal,
    close,
  };
}
