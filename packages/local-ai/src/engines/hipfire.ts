import { homedir } from "node:os";
import { join } from "node:path";

import { resolveDeps } from "../defaults.js";
import { LocalAiError } from "../errors.js";
import type {
  EngineAdapter,
  EngineDetection,
  EngineProfile,
  LocalAiDeps,
  ModelInfo,
  ModelState,
  OwnedChild,
  StoreRootInfo,
} from "../types.js";
import {
  appendBoundedLines,
  arrayOf,
  boundedTail,
  directoryBytesUsed,
  fetchJson,
  fetchOk,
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
 * honestly `stop-mapped`: it stops the daemon serving the model. Adapters are stateless per
 * call, so a failed pull or remove never disturbs other models.
 */

const ENGINE_ID = "hipfire" as const;
const DEFAULT_BASE_URL = "http://127.0.0.1:8000";
const START_TIMEOUT_MS = 10_000;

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
  let ownedChild: OwnedChild | undefined;

  function binaryPath(): string | null {
    return resolved.which(binaryName);
  }

  function assertLoopback(profile?: EngineProfile): void {
    if (loopback) return;
    if (profile?.engine === ENGINE_ID && profile.nonLoopbackOptIn === true) return;
    throw new LocalAiError("LOCAL_AI_ENGINE_UNAVAILABLE");
  }

  async function runCli(args: string[], signal?: AbortSignal): Promise<ProcessOutcome> {
    const binary = binaryPath();
    if (binary === null) throw new LocalAiError("LOCAL_AI_ENGINE_UNAVAILABLE");
    let result: ProcessOutcome;
    try {
      result = await resolved.process.run(binary, args, { signal });
    } catch {
      throw new LocalAiError("LOCAL_AI_ENGINE_UNAVAILABLE");
    }
    appendBoundedLines(logLines, result.stderr);
    return result;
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

  async function ensureServing(): Promise<void> {
    if (await health()) return;
    const binary = binaryPath();
    if (binary === null) throw new LocalAiError("LOCAL_AI_ENGINE_UNAVAILABLE");
    if (ownedChild === undefined) {
      const child = resolved.spawnOwned(binary, [...DAEMON_ARGS]);
      ownedChild = child;
      child.onExit(() => {
        if (ownedChild === child) ownedChild = undefined;
      });
    }
    const ready = await pollUntil(() => health(), resolved.now, START_TIMEOUT_MS);
    if (!ready) throw new LocalAiError("LOCAL_AI_ENGINE_UNAVAILABLE");
  }

  async function stopDaemon(signal?: AbortSignal): Promise<void> {
    if (ownedChild !== undefined) {
      const child = ownedChild;
      ownedChild = undefined;
      await child.stop();
      return;
    }
    const result = await runCli([...STOP_ARGS], signal);
    if (result.exitCode !== 0) throw new LocalAiError("LOCAL_AI_FAILED");
  }

  async function loadModel(
    modelId: string,
    options?: { signal?: AbortSignal },
  ): Promise<ModelInfo> {
    await ensureServing();
    const info =
      (await inspect(modelId, options?.signal).catch(() => null)) ??
      makeHipfireModel(modelId, undefined, "loaded");
    info.state = "loaded";
    return info;
  }

  async function unloadModel(
    modelId: string,
    options?: { signal?: AbortSignal },
  ): Promise<ModelInfo> {
    await stopDaemon(options?.signal);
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
      // Hipfire's installer downloads ROCm kernels for the host GPU; that vendor step stays an
      // owner decision with exact instructions, never an automated download. A present binary
      // needs no install at all.
      if (binaryPath() !== null) {
        request.onProgress?.({ state: "succeeded" });
        return { status: "installed" as const };
      }
      throw new LocalAiError("LOCAL_AI_UNSUPPORTED");
    },

    async pull(request) {
      assertLoopback();
      request.onProgress?.({ state: "running" });
      let result: ProcessOutcome;
      try {
        result = await runCli([...PULL_ARGS, request.reference], request.signal);
      } catch (error) {
        request.onProgress?.({ state: "failed" });
        throw error;
      }
      appendBoundedLines(logLines, result.stdout);
      if (result.exitCode !== 0) {
        request.onProgress?.({ state: "failed" });
        const combined = `${result.stderr}\n${result.stdout}`.toLowerCase();
        const unsuitable = combined.includes("rocm") || combined.includes("unsupported gpu/arch");
        throw new LocalAiError(unsuitable ? "LOCAL_AI_UNSUPPORTED" : "LOCAL_AI_DOWNLOAD_FAILED");
      }
      const model =
        (await inspect(request.reference, request.signal).catch(() => null)) ??
        makeHipfireModel(request.reference, undefined, "unknown");
      request.onProgress?.({ state: "succeeded" });
      return model;
    },

    async remove(modelId, options) {
      assertLoopback(options?.profile);
      const result = await runCli([...REMOVE_ARGS, modelId], options?.signal);
      if (result.exitCode !== 0) throw new LocalAiError("LOCAL_AI_FAILED");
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
      await ensureServing();
      return null;
    },

    async stop(modelId, options) {
      assertLoopback(options?.profile);
      if (modelId !== undefined) return unloadModel(modelId, options);
      await stopDaemon(options?.signal);
      return null;
    },

    health,

    async tailLog(lines) {
      return boundedTail(logLines, lines ?? 200);
    },

    async storeRoot() {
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
