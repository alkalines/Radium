import { homedir } from "node:os";
import { join } from "node:path";

import { resolveDeps } from "../defaults.js";
import { errorDetailFromText, LocalAiError } from "../errors.js";
import type {
  EngineAdapter,
  EngineDetection,
  EngineProfile,
  LocalAiDeps,
  ModelInfo,
  ModelState,
  OperationOptions,
  OwnedChild,
  StoreRootInfo,
} from "../types.js";
import {
  boundedDockerLogLines,
  createDockerRunner,
  dockerFailureCode,
  dockerImageAbsent,
  dockerImagePresent,
  ensureDockerImagesForInstall,
} from "./docker.js";
import {
  appendBoundedLines,
  arrayOf,
  boundedTail,
  directoryBytesUsed,
  fetchJson,
  fetchOk,
  httpErrorDetail,
  isLoopbackUrl,
  normalizeBaseUrl,
  numberOf,
  parseVersionOutput,
  pollUntil,
  recordOf,
  stringOf,
  type FetchFunction,
} from "./http.js";

/*
 * Hipfire adapter (task 1.4b): the host-installed `hipfire` binary's daemon as an owned child
 * (`hipfire serve`, loopback OpenAI-compatible HTTP on 127.0.0.1:8000 by default), with the CLI
 * for pull/list/remove/stop. The package never runs Hipfire's installer and never downloads
 * kernels — installation stays an owner host decision, and ROCm/GPU-suitability failures map to
 * the fixed `LOCAL_AI_UNSUPPORTED` code. The CLI subcommand spellings below are the adapter's
 * best knowledge of the surface and live in constants so an owner-hardware check can correct
 * them in one place. Hipfire has no per-model residency distinct from its daemon, so unload is
 * honestly `stop-mapped`: it stops the daemon serving the model. A profile may instead select
 * Docker mode (`runMode: "docker"`): one Radium-managed container from the published Hipfire
 * image (ROCm device passthrough, loopback publish) serves the same HTTP API, and pull/remove
 * execute inside it. Adapters are stateless per call, so a failed pull or remove never
 * disturbs other models.
 */

const ENGINE_ID = "hipfire" as const;
const DEFAULT_BASE_URL = "http://127.0.0.1:8000";
const START_TIMEOUT_MS = 10_000;
/** Docker mode: the one Radium-managed container and its fixed shapes (upstream compose stack). */
const CONTAINER_NAME = "radium-hipfire";
const CONTAINER_PREFIX = "radium-hipfire";
const DOCKER_DEFAULT_IMAGE = "ghcr.io/warpfront/hipfire:latest";
const CONTAINER_PORT = 11435;
const MODELS_VOLUME = "radium-hipfire-models";
const CONFIG_VOLUME = "radium-hipfire-config";
const KERNELS_VOLUME = "radium-hipfire-kernels";
/** A cold container preloads its model before serving models; the health poll budget covers it. */
const DOCKER_START_TIMEOUT_MS = 120_000;

const DAEMON_ARGS = ["serve"];
const VERSION_ARGS = ["--version"];
const LIST_ARGS = ["list"];
const PULL_ARGS = ["pull"];
const REMOVE_ARGS = ["remove"];
const STOP_ARGS = ["stop"];

type ProcessOutcome = { stdout: string; stderr: string; exitCode: number };

function makeHipfireModel(
  modelId: string,
  sizeBytes: number | undefined,
  state: ModelState,
): ModelInfo {
  const info: ModelInfo = {
    engine: ENGINE_ID,
    modelId,
    capabilities: ["chat"],
    capabilitiesKnown: true,
    state,
  };
  if (sizeBytes !== undefined) info.sizeBytes = sizeBytes;
  return info;
}

/** A byte-size token such as `4294967296`, `4.2GB`, or `512MB`; undefined when not numeric. */
function parseSizeToken(token: string): number | undefined {
  const match = token.replace(/,/g, "").match(/^(\d+(?:\.\d+)?)(B|KB|MB|GB|TB)?$/i);
  if (match === null) return undefined;
  const value = Number(match[1]);
  const unit = (match[2] ?? "B").toUpperCase();
  const exponent = ["B", "KB", "MB", "GB", "TB"].indexOf(unit);
  return Math.round(value * 1024 ** exponent);
}

/** Parse `hipfire list` text output: one model per line, name first, optional size later. */
function parseListText(text: string): ModelInfo[] {
  const models: ModelInfo[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^[*-]\s+/, "");
    if (line === "") continue;
    const tokens = line.split(/\s+/);
    const name = tokens[0];
    if (name === undefined || name === "") continue;
    let sizeBytes: number | undefined;
    for (const token of tokens.slice(1)) {
      sizeBytes = parseSizeToken(token);
      if (sizeBytes !== undefined) break;
    }
    // The CLI catalog carries no residency field and the daemon serves one configured model,
    // so listed residency honestly stays unknown until load/unload acts on a specific model.
    models.push(makeHipfireModel(name, sizeBytes, "unknown"));
  }
  return models;
}

/** Parse a JSON `hipfire list` payload (array, or an object wrapping one) into model entries. */
function parseListValue(value: unknown): ModelInfo[] {
  const record = recordOf(value);
  const entries = Array.isArray(value)
    ? value
    : [...arrayOf(record?.models), ...arrayOf(record?.data)];
  const models: ModelInfo[] = [];
  for (const entry of entries) {
    const id = stringOf(entry);
    const entryRecord = recordOf(entry);
    const name =
      id ??
      (entryRecord === null
        ? undefined
        : (stringOf(entryRecord.name) ?? stringOf(entryRecord.id) ?? stringOf(entryRecord.model)));
    if (name === undefined) continue;
    const sizeBytes =
      entryRecord === null
        ? undefined
        : (numberOf(entryRecord.size) ?? numberOf(entryRecord.sizeBytes));
    models.push(makeHipfireModel(name, sizeBytes, "unknown"));
  }
  return models;
}

/** Parse CLI list output, tolerating JSON payloads and plain text lines alike. */
function parseListOutput(stdout: string): ModelInfo[] {
  const trimmed = stdout.trim();
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      return parseListValue(JSON.parse(trimmed) as unknown);
    } catch {
      // Fall through to text parsing: a malformed payload still yields its first tokens.
    }
  }
  return parseListText(stdout);
}

/** Create the Hipfire adapter; all host access goes through the injected deps. */
export function createHipfireAdapter(deps: LocalAiDeps): EngineAdapter {
  const resolved = resolveDeps(deps);
  const fetchFn: FetchFunction = resolved.fetch;
  const base = normalizeBaseUrl(resolved.endpoints?.[ENGINE_ID] ?? DEFAULT_BASE_URL);
  const loopback = isLoopbackUrl(base);
  const binaryName = resolved.hipfireBinary ?? "hipfire";
  const logLines: string[] = [];
  const runner = createDockerRunner(resolved);
  let ownedChild: OwnedChild | undefined;

  function binaryPath(): string | null {
    return resolved.which(binaryName);
  }

  function assertLoopback(profile?: EngineProfile): void {
    if (loopback) return;
    if (profile?.engine === ENGINE_ID && profile.nonLoopbackOptIn === true) return;
    throw new LocalAiError("LOCAL_AI_ENGINE_UNAVAILABLE");
  }

  /** The profile's effective run mode; unset is binary, preserving today's behavior. */
  function profileRunMode(profile?: EngineProfile): "binary" | "docker" {
    return profile?.engine === ENGINE_ID ? (profile.runMode ?? "binary") : "binary";
  }

  /** Host port the Docker container publishes: the profile bind port, else the base URL's. */
  function publishPort(profile?: EngineProfile): number {
    if (profile?.engine === ENGINE_ID && profile.bindPort !== undefined) return profile.bindPort;
    try {
      const parsed = Number(new URL(base).port);
      return Number.isInteger(parsed) && parsed > 0 ? parsed : CONTAINER_PORT;
    } catch {
      return CONTAINER_PORT;
    }
  }

  /**
   * Run the Hipfire CLI in the profile's mode: `docker exec` in the Radium container for
   * Docker mode, the host binary otherwise. Both append stderr to the bounded local log.
   */
  async function runCli(
    args: string[],
    signal?: AbortSignal,
    profile?: EngineProfile,
  ): Promise<ProcessOutcome> {
    if (profileRunMode(profile) !== "docker" && binaryPath() === null) {
      throw new LocalAiError("LOCAL_AI_ENGINE_UNAVAILABLE");
    }
    let result: ProcessOutcome;
    try {
      result =
        profileRunMode(profile) === "docker"
          ? await runner.run(["exec", CONTAINER_NAME, "hipfire", ...args], { signal })
          : await resolved.process.run(binaryPath() ?? "", args, { signal });
    } catch {
      throw new LocalAiError("LOCAL_AI_ENGINE_UNAVAILABLE");
    }
    appendBoundedLines(logLines, result.stderr);
    return result;
  }

  /** Whether Radium's own Hipfire container exists on this host (running or stopped). */
  async function containerExists(signal?: AbortSignal): Promise<boolean> {
    const containers = await runner.listContainers(CONTAINER_PREFIX, { signal }).catch(() => []);
    return containers.some((container) => container.name === CONTAINER_NAME);
  }

  function availableDetection(version: string | undefined): EngineDetection {
    const detection: EngineDetection = {
      engine: ENGINE_ID,
      available: true,
      unloadSupport: "stop-mapped",
      endpoint: { url: `${base}/v1`, kind: "openai-compatible" },
    };
    if (version !== undefined) detection.version = version;
    return detection;
  }

  async function health(signal?: AbortSignal): Promise<boolean> {
    if (!loopback) return false;
    return fetchOk(fetchFn, `${base}/v1/models`, signal);
  }

  async function detect(signal?: AbortSignal): Promise<EngineDetection> {
    if (!loopback) {
      return {
        engine: ENGINE_ID,
        available: false,
        reason: "non-loopback-refused",
        unloadSupport: "stop-mapped",
      };
    }
    const models = await fetchJson(fetchFn, `${base}/v1/models`, { signal });
    const binary = binaryPath();
    if (models.ok) {
      return availableDetection(stringOf(recordOf(models.value)?.version));
    }
    if (binary !== null) {
      // Binary present but daemon down: report available (start() spawns the daemon) with the
      // version the CLI itself reports; detection never spawns or installs anything.
      let version: string | undefined;
      try {
        const result = await resolved.process.run(binary, [...VERSION_ARGS], { signal });
        appendBoundedLines(logLines, result.stderr);
        if (result.exitCode === 0) version = parseVersionOutput(result.stdout);
      } catch {
        version = undefined;
      }
      return availableDetection(version);
    }
    // No daemon and no binary: Docker mode counts only when Hipfire is actually here —
    // its container exists or its image is pulled. Docker alone is installable, not
    // available, and the row then offers Install… like any not-installed engine.
    const docker = await runner.available(signal).catch(() => ({ ok: false }));
    if (
      docker.ok &&
      ((await containerExists(signal)) ||
        (await dockerImagePresent(runner, DOCKER_DEFAULT_IMAGE, { signal })))
    ) {
      return availableDetection(undefined);
    }
    return {
      engine: ENGINE_ID,
      available: false,
      reason: "binary-missing",
      unloadSupport: "stop-mapped",
    };
  }

  async function listFromHttp(signal?: AbortSignal): Promise<ModelInfo[]> {
    const response = await fetchJson(fetchFn, `${base}/v1/models`, { signal });
    if (!response.ok) {
      throw new LocalAiError(
        response.status === 0 ? "LOCAL_AI_ENGINE_UNAVAILABLE" : "LOCAL_AI_FAILED",
        httpErrorDetail(response),
      );
    }
    return parseListValue(response.value);
  }

  async function list(signal?: AbortSignal): Promise<ModelInfo[]> {
    assertLoopback();
    if (binaryPath() !== null) {
      try {
        const result = await runCli([...LIST_ARGS], signal);
        if (result.exitCode === 0) return parseListOutput(result.stdout);
      } catch {
        // CLI unavailable: fall back to the daemon's OpenAI-compatible listing below.
      }
    }
    return listFromHttp(signal);
  }

  async function inspect(modelId: string, signal?: AbortSignal): Promise<ModelInfo | null> {
    assertLoopback();
    const models = await list(signal).catch(() => []);
    return models.find((entry) => entry.modelId === modelId) ?? null;
  }

  /**
   * Ensure the Docker-mode container serves: already healthy, else start the existing
   * container, else launch it with upstream's ROCm passthrough and volumes. Models persist
   * in the profile store root bind-mounted at the engine's models path when one is set,
   * else named volumes that uninstall never removes.
   */
  async function ensureServingDocker(profile?: EngineProfile, signal?: AbortSignal): Promise<void> {
    if (await health(signal)) return;
    if (await containerExists(signal)) {
      await runner.run(["start", CONTAINER_NAME], { signal }).catch(() => undefined);
    } else {
      const host = profile?.engine === ENGINE_ID ? profile.bindHost : undefined;
      const publishHost = host !== undefined && host.trim() !== "" ? host.trim() : "127.0.0.1";
      const models =
        profile?.engine === ENGINE_ID && profile.storeRoot !== undefined
          ? `${profile.storeRoot}:/home/hipfire/.hipfire/models`
          : `${MODELS_VOLUME}:/home/hipfire/.hipfire/models`;
      const result = await runner.runContainer(
        [
          "-d",
          "--restart",
          "unless-stopped",
          "--name",
          CONTAINER_NAME,
          "--device",
          "/dev/kfd",
          "--device",
          "/dev/dri",
          "--group-add",
          "video",
          "--group-add",
          "render",
          "--security-opt",
          "seccomp=unconfined",
          "-e",
          "HIPFIRE_HOST=0.0.0.0",
          "-p",
          `${publishHost}:${publishPort(profile)}:${CONTAINER_PORT}`,
          "-v",
          models,
          "-v",
          `${CONFIG_VOLUME}:/home/hipfire/.hipfire`,
          "-v",
          `${KERNELS_VOLUME}:/var/cache/hipfire`,
          (profile?.engine === ENGINE_ID ? profile.image : undefined) ?? DOCKER_DEFAULT_IMAGE,
        ],
        { signal },
      );
      if (result.exitCode !== 0) {
        throw new LocalAiError(dockerFailureCode(result, "LOCAL_AI_ENGINE_UNAVAILABLE"));
      }
    }
    const ready = await pollUntil(() => health(signal), resolved.now, DOCKER_START_TIMEOUT_MS);
    if (!ready) throw new LocalAiError("LOCAL_AI_ENGINE_UNAVAILABLE");
  }

  /** Ensure something serves this engine: the Docker container in Docker mode, else binary. */
  async function ensureServing(profile?: EngineProfile, signal?: AbortSignal): Promise<void> {
    if (profileRunMode(profile) === "docker") {
      await ensureServingDocker(profile, signal);
      return;
    }
    if (await health(signal)) return;
    const binary = binaryPath();
    if (binary === null) throw new LocalAiError("LOCAL_AI_ENGINE_UNAVAILABLE");
    if (ownedChild === undefined) {
      const child = resolved.spawnOwned(binary, [...DAEMON_ARGS]);
      ownedChild = child;
      child.onExit(() => {
        if (ownedChild === child) ownedChild = undefined;
      });
    }
    const ready = await pollUntil(() => health(signal), resolved.now, START_TIMEOUT_MS);
    if (!ready) throw new LocalAiError("LOCAL_AI_ENGINE_UNAVAILABLE");
  }

  async function stopDaemon(profile?: EngineProfile, signal?: AbortSignal): Promise<void> {
    if (profileRunMode(profile) === "docker") {
      await runner.stopContainer(CONTAINER_NAME, { signal });
      return;
    }
    if (ownedChild !== undefined) {
      const child = ownedChild;
      ownedChild = undefined;
      await child.stop();
      return;
    }
    const result = await runCli([...STOP_ARGS], signal, profile);
    if (result.exitCode !== 0) {
      throw new LocalAiError(
        "LOCAL_AI_FAILED",
        errorDetailFromText(`${result.stderr}\n${result.stdout}`),
      );
    }
  }

  async function loadModel(modelId: string, options?: OperationOptions): Promise<ModelInfo> {
    await ensureServing(options?.profile, options?.signal);
    const info =
      (await inspect(modelId, options?.signal).catch(() => null)) ??
      makeHipfireModel(modelId, undefined, "loaded");
    info.state = "loaded";
    return info;
  }

  async function unloadModel(modelId: string, options?: OperationOptions): Promise<ModelInfo> {
    await stopDaemon(options?.profile, options?.signal);
    const info =
      (await inspect(modelId, options?.signal).catch(() => null)) ??
      makeHipfireModel(modelId, undefined, "unloaded");
    info.state = "unloaded";
    return info;
  }

  return {
    id: ENGINE_ID,

    detect,

    capabilityMatrix() {
      return { engine: ENGINE_ID, formats: ["hipfire"], unloadSupport: "stop-mapped" };
    },

    list,

    inspect,

    async install(request) {
      // Docker mode installs by pulling the published image (the shared helper owns the
      // Docker-missing / socket-refused branches); no host ROCm install is involved.
      if (request.runMode === "docker") {
        request.onProgress?.({ state: "running" });
        try {
          const availability = await runner.available(request.signal);
          await ensureDockerImagesForInstall(
            resolved,
            runner,
            availability,
            [request.image ?? DOCKER_DEFAULT_IMAGE],
            request.runPrivileged,
            request.signal,
          );
        } catch (error) {
          request.onProgress?.({ state: "failed" });
          throw error instanceof LocalAiError
            ? error
            : new LocalAiError("LOCAL_AI_DOWNLOAD_FAILED");
        }
        request.onProgress?.({ state: "succeeded" });
        return { status: "installed" as const };
      }
      // Hipfire's installer downloads ROCm kernels for the host GPU; that vendor step stays an
      // owner decision with exact instructions, never an automated download. A present binary
      // needs no install at all.
      if (binaryPath() !== null) {
        request.onProgress?.({ state: "succeeded" });
        return { status: "installed" as const };
      }
      throw new LocalAiError("LOCAL_AI_UNSUPPORTED");
    },

    async uninstall(request) {
      // Docker mode removes Radium's container and image — never the model/config volumes.
      // Binary installs are the owner's own (vendor installer), never Radium's to remove.
      if (request.runMode !== "docker") throw new LocalAiError("LOCAL_AI_UNSUPPORTED");
      request.onProgress?.({ state: "running" });
      try {
        await runner
          .stopContainer(CONTAINER_NAME, { signal: request.signal })
          .catch(() => undefined);
        await runner
          .removeContainer(CONTAINER_NAME, { signal: request.signal })
          .catch(() => undefined);
        const removed = await runner.run(["image", "rm", request.image ?? DOCKER_DEFAULT_IMAGE], {
          signal: request.signal,
        });
        if (removed.exitCode !== 0 && !dockerImageAbsent(removed)) {
          throw new LocalAiError(dockerFailureCode(removed, "LOCAL_AI_FAILED"));
        }
      } catch (error) {
        request.onProgress?.({ state: "failed" });
        throw error instanceof LocalAiError ? error : new LocalAiError("LOCAL_AI_FAILED");
      }
      request.onProgress?.({ state: "succeeded" });
      return { status: "uninstalled" as const };
    },

    async pull(request) {
      assertLoopback(request.profile);
      request.onProgress?.({ state: "running" });
      let result: ProcessOutcome;
      try {
        // Docker-mode pull executes inside the container, so it must be serving first.
        if (profileRunMode(request.profile) === "docker") {
          await ensureServingDocker(request.profile, request.signal);
        }
        result = await runCli([...PULL_ARGS, request.reference], request.signal, request.profile);
      } catch (error) {
        request.onProgress?.({ state: "failed" });
        throw error;
      }
      appendBoundedLines(logLines, result.stdout);
      if (result.exitCode !== 0) {
        request.onProgress?.({ state: "failed" });
        const combined = `${result.stderr}\n${result.stdout}`.toLowerCase();
        const unsuitable = combined.includes("rocm") || combined.includes("unsupported gpu/arch");
        throw new LocalAiError(
          unsuitable ? "LOCAL_AI_UNSUPPORTED" : "LOCAL_AI_DOWNLOAD_FAILED",
          errorDetailFromText(`${result.stderr}\n${result.stdout}`),
        );
      }
      const model =
        (await inspect(request.reference, request.signal).catch(() => null)) ??
        makeHipfireModel(request.reference, undefined, "unknown");
      request.onProgress?.({ state: "succeeded" });
      return model;
    },

    async remove(modelId, options) {
      assertLoopback(options?.profile);
      if (profileRunMode(options?.profile) === "docker") {
        await ensureServingDocker(options?.profile, options?.signal);
      }
      const result = await runCli([...REMOVE_ARGS, modelId], options?.signal, options?.profile);
      if (result.exitCode !== 0) {
        throw new LocalAiError(
          "LOCAL_AI_FAILED",
          errorDetailFromText(`${result.stderr}\n${result.stdout}`),
        );
      }
    },

    load(modelId, options) {
      assertLoopback(options?.profile);
      return loadModel(modelId, options);
    },

    unload(modelId, options) {
      assertLoopback(options?.profile);
      return unloadModel(modelId, options);
    },

    async start(modelId, options) {
      assertLoopback(options?.profile);
      if (modelId !== undefined) return loadModel(modelId, options);
      await ensureServing(options?.profile, options?.signal);
      return null;
    },

    async stop(modelId, options) {
      assertLoopback(options?.profile);
      if (modelId !== undefined) return unloadModel(modelId, options);
      await stopDaemon(options?.profile, options?.signal);
      return null;
    },

    health,

    async tailLog(lines) {
      if (await containerExists()) {
        const logs = await runner.logs(CONTAINER_NAME, lines).catch(() => undefined);
        if (logs !== undefined && logs.exitCode === 0) return boundedDockerLogLines(logs, lines);
      }
      return boundedTail(logLines, lines ?? 200);
    },

    async storeRoot() {
      // A Radium container on this host means Docker-mode volumes: engine-managed storage.
      if (await containerExists().catch(() => false)) {
        return { engine: ENGINE_ID, relocatable: false };
      }
      const fromEnv = resolved.env?.HIPFIRE_MODELS_DIR;
      const root =
        fromEnv !== undefined && fromEnv.length > 0
          ? fromEnv
          : join(resolved.homeDir ?? resolved.env?.HOME ?? homedir(), ".hipfire", "models");
      const info: StoreRootInfo = { engine: ENGINE_ID, root, relocatable: true };
      const bytesUsed = await directoryBytesUsed(root);
      if (bytesUsed !== undefined) info.bytesUsed = bytesUsed;
      return info;
    },

    async close() {
      if (ownedChild === undefined) return;
      const child = ownedChild;
      ownedChild = undefined;
      await child.stop();
    },
  };
}
