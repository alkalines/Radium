import { basename, dirname, join } from "node:path";

import { resolveDeps } from "../defaults.js";
import { boundedErrorDetail, LocalAiError } from "../errors.js";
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
  boundedLogLines,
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

/** Session memory of models this adapter pulled/imported/started, keyed by container slug. */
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
  contextLength?: number;
  /** Configured concurrent-sequence capacity from the profile that started this model. */
  maxNumSeqs?: number;
}

/** The bind mounts and `--model` argument one start resolves its weights source to. */
interface ModelMount {
  mounts: string[];
  modelArg: string;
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
   * GPU argv for a profile: verbatim gpuFlags when set, else `--gpus=all` for device "all" or
   * whenever a saved distribution spans GPUs (tensor/pipeline parallel sizes above one), so a
   * multi-GPU launch never starts with only the first device visible.
   */
  function gpuArgsFor(
    profile: Extract<EngineProfile, { engine: "vllm-docker" }> | undefined,
  ): string[] {
    if (profile?.gpuFlags && profile.gpuFlags.length > 0) return [...profile.gpuFlags];
    const spansGpus =
      (profile?.tensorParallelSize ?? 1) > 1 || (profile?.pipelineParallelSize ?? 1) > 1;
    if (profile?.device === "all" || spansGpus) return ["--gpus=all"];
    return [];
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
      return {
        mounts: [`${profile.storeRoot}:/models:ro`],
        modelArg: pathLike ? `/models/${reference.replace(/^\/+/, "")}` : reference,
      };
    }
    return { mounts: [], modelArg: reference };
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
    if (profile?.storeRoot !== undefined) info.storeRoot = profile.storeRoot;
    const storePath = entry.weightsDir ?? entry.storePath;
    if (storePath !== undefined) info.storePath = storePath;
    return info;
  }

  /**
   * Translate a start's profile and session-known model state into the `docker run` argv
   * (arguments after `docker run`; the runner prepends `run`). GPU flags are appended
   * verbatim, each profile entry as ONE argv token (use the `=` form, e.g. `--gpus=all`, or
   * separate entries `--gpus`, `all` — never a shell string); with no gpuFlags, device "all"
   * or a tensor/pipeline parallel size above one adds `--gpus=all`, and anything else adds
   * nothing (CPU-visible by default). Saved distribution fields append their vLLM launch flags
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
    if (profile?.kvCacheDtype) args.push("--kv-cache-dtype", profile.kvCacheDtype);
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
    if (profile?.gpuMemoryUtilization !== undefined) {
      args.push("--gpu-memory-utilization", String(profile.gpuMemoryUtilization));
    }
    // Recipe-specific flags (remote code, logits processors, ...) come last so they win.
    if (profile?.extraArgs) args.push(...profile.extraArgs);
    return args;
  }

  async function detect(signal?: AbortSignal): Promise<EngineDetection> {
    try {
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
    const slug = dockerContainerSlug(modelId);
    const entry: KnownModel = known.get(slug) ?? { modelId };
    entry.modelId = modelId;
    entry.reference = modelId;
    if (request.contextLength !== undefined) entry.contextLength = request.contextLength;
    known.set(slug, entry);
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
    const slug = dockerContainerSlug(modelId);
    const existing = known.get(slug);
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
    known.set(slug, entry);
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
    const entry: KnownModel = known.get(slug) ?? { modelId };
    entry.modelId = modelId;
    if (profile?.contextLength !== undefined) entry.contextLength = profile.contextLength;
    known.set(slug, entry);
    reportOperationProgress(options, "succeeded");
    const info = infoForKnown(entry);
    info.state = "stopped";
    return info;
  }

  async function remove(modelId: string, options?: OperationOptions): Promise<void> {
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
      return boundedLogLines(result.stdout, lines);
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
    known.set(slug, entry);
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
