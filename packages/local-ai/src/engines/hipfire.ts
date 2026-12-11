import { homedir } from "node:os";
import { join } from "node:path";

import { resolveDeps } from "../defaults.js";
import { errorDetailFromText, LocalAiError } from "../errors.js";
import type {
  CatalogueEntry,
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
 * disturbs other models. Listed residency comes from the daemon's own `/health` report
 * (resident/loading model, served context) overlaid on the store list, and a load switches
 * residency with a one-token chat probe naming the model (upstream reloads on a model
 * switch; there is no load endpoint) after waiting out an in-flight load of the same model.
 * Models carry the `hipfire` format: upstream MQ/HFQ files are converted bytes no other
 * engine serves. The pullable registry comes from the same CLI (`list -r`): tags Hipfire
 * would accept a pull for, reported as catalogue entries with draft sidecar tags excluded
 * (a base pull already fetches its declared drafts). The daemon also unloads its model
 * after its own idle timeout (`serve`
 * config, 300s unconfigured) while staying up; a profile's `idleTimeoutSeconds` sets it
 * explicitly at spawn, and the resident model's KV mode is reported from the daemon where
 * it answers (`/stats` loaded config / load summary), never guessed.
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
/** Budget for waiting out an already-loading resident switch before probing. */
const LOAD_WAIT_MS = 300_000;

const DAEMON_ARGS = ["serve"];
const VERSION_ARGS = ["--version"];
/** JSON list: local entries carry real byte sizes and their registry tag (text is a fallback). */
const LIST_ARGS = ["list", "-j"];
/** Remote listing: `-r` also lists pullable registry tags beside the local entries. */
const REMOTE_LIST_ARGS = ["list", "-r", "-j"];
const REMOTE_LIST_TEXT_ARGS = ["list", "-r"];
/** Catalogue entries one listing returns at most; mirrors the wire report bound. */
const MAX_CATALOGUE_ENTRIES = 128;
const PULL_ARGS = ["pull"];
const REMOVE_ARGS = ["remove"];
const STOP_ARGS = ["stop"];

type ProcessOutcome = { stdout: string; stderr: string; exitCode: number };

/**
 * The Hipfire quant label a file/tag name carries (`qwen3.5-9b.mq4` → `mq4`), when the last
 * extension reads as one (letters then a digit); anything else names no quant.
 */
function quantVariantOf(name: string): string | undefined {
  const file = name.split("/").at(-1) ?? name;
  const dot = file.lastIndexOf(".");
  if (dot < 0) return undefined;
  const extension = file.slice(dot + 1).toLowerCase();
  return /^[a-z]{2,}\d[a-z0-9-]*$/.test(extension) ? extension : undefined;
}

/** A daemon-reported KV mode token, bounded for reporting; anything unreadable stays unknown. */
function kvModeToken(value: unknown): string | undefined {
  const mode = typeof value === "string" ? value : stringOf(recordOf(value)?.mode);
  const token = mode?.trim().toLowerCase();
  return token === undefined || token === "" ? undefined : token.slice(0, 32);
}

function makeHipfireModel(
  modelId: string,
  sizeBytes: number | undefined,
  state: ModelState,
): ModelInfo {
  // Hipfire's MQ/HFQ files are its own converted format: no other engine serves these bytes,
  // so the format is stated on every model (never the GGUF/safetensors source it came from).
  const info: ModelInfo = {
    engine: ENGINE_ID,
    modelId,
    format: "hipfire",
    capabilities: ["chat"],
    capabilitiesKnown: true,
    state,
  };
  if (sizeBytes !== undefined) info.sizeBytes = sizeBytes;
  const quantVariant = quantVariantOf(modelId);
  if (quantVariant !== undefined) info.quantVariant = quantVariant;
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
    if (line === "" || line.endsWith(":") || line.startsWith("No local models")) continue;
    const tokens = line.split(/\s+/);
    const name = tokens[0];
    if (name === undefined || name === "") continue;
    let sizeBytes: number | undefined;
    for (let index = 1; index < tokens.length; index += 1) {
      const token = tokens[index];
      if (token === undefined) continue;
      // The CLI prints sizes as two tokens (`15.23 GB`); pair a bare number with its unit.
      const next = tokens[index + 1];
      const sized =
        next !== undefined && /^(B|KB|MB|GB|TB)$/i.test(next) ? `${token}${next}` : token;
      sizeBytes = parseSizeToken(sized);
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
    // CLI JSON names the artifact file and maps it back to its registry tag; the tag is the
    // id pulls and facts key by, so it wins over the filename. HTTP lists carry only `id`.
    const name =
      id ??
      (entryRecord === null
        ? undefined
        : (stringOf(entryRecord.registry_tag) ??
          stringOf(entryRecord.name) ??
          stringOf(entryRecord.id) ??
          stringOf(entryRecord.model)));
    if (name === undefined) continue;
    const sizeBytes =
      entryRecord === null
        ? undefined
        : (numberOf(entryRecord.size_bytes) ??
          numberOf(entryRecord.sizeBytes) ??
          numberOf(entryRecord.size));
    const model = makeHipfireModel(name, sizeBytes, "unknown");
    const path = entryRecord === null ? undefined : stringOf(entryRecord.path);
    if (path !== undefined) {
      model.storePath = path;
      // The store file's own extension names the quant (`…/qwen3.5-9b.mq4` → `mq4`) more
      // reliably than the registry tag does.
      const quantVariant = quantVariantOf(path);
      if (quantVariant !== undefined) model.quantVariant = quantVariant;
    }
    // The resident entry's load summary names the KV mode it loaded with, when reported.
    const loadSummary = entryRecord === null ? null : recordOf(entryRecord.load_summary);
    const kvMode = loadSummary === null ? undefined : kvModeToken(loadSummary.kv);
    if (kvMode !== undefined) model.kvCacheDtype = kvMode;
    // HTTP lists mark the resident model alone with meta/load_summary (upstream contract);
    // the daemon-health overlay in `list` refines this, but the marker alone proves residency.
    if (
      entryRecord !== null &&
      (entryRecord.meta !== undefined || entryRecord.load_summary !== undefined)
    ) {
      model.state = "loaded";
    }
    models.push(model);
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

/**
 * Whether a registry entry names a draft sidecar rather than a servable model. Drafts are
 * pulled beside their base model by the registry itself, so offering one as a standalone
 * catalogue entry would promise a model Hipfire does not sell that way.
 */
function isDraftSidecar(tag: string, file: string | undefined): boolean {
  const haystack = `${tag} ${file ?? ""}`.toLowerCase();
  return haystack.includes("draft") || haystack.includes("dflash");
}

/** Decimal-GB figure to bytes, the unit the registry's `size_gb` fields declare. */
function gbToBytes(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? Math.round(value * 1e9)
    : undefined;
}

/** One catalogue entry from a JSON registry value, or `null` when it names no pullable tag. */
function catalogueEntryFromValue(value: unknown, tagHint?: string): CatalogueEntry | null {
  const record = recordOf(value);
  const tag =
    (record === null ? undefined : (stringOf(record.tag) ?? stringOf(record.registry_tag))) ??
    tagHint ??
    stringOf(value);
  if (tag === undefined || tag === "") return null;
  const name =
    record === null ? undefined : (stringOf(record.name) ?? stringOf(record.file) ?? undefined);
  if (isDraftSidecar(tag, name)) return null;
  const entry: CatalogueEntry = { engine: ENGINE_ID, tag: tag.slice(0, 128) };
  if (name !== undefined && name !== tag) entry.name = name.slice(0, 256);
  const sizeBytes =
    record === null
      ? undefined
      : (numberOf(record.size_bytes) ??
        numberOf(record.sizeBytes) ??
        gbToBytes(numberOf(record.size_gb)));
  if (sizeBytes !== undefined) entry.sizeBytes = sizeBytes;
  const quantVariant =
    (record === null ? undefined : (stringOf(record.quant) ?? stringOf(record.quantVariant))) ??
    quantVariantOf(name ?? tag);
  if (quantVariant !== undefined) entry.quantVariant = quantVariant.slice(0, 64);
  const description =
    record === null ? undefined : (stringOf(record.desc) ?? stringOf(record.description));
  if (description !== undefined && description !== "")
    entry.description = description.slice(0, 512);
  const minVramBytes =
    record === null
      ? undefined
      : (numberOf(record.min_vram_bytes) ??
        numberOf(record.minVramBytes) ??
        gbToBytes(numberOf(record.min_vram_gb)));
  if (minVramBytes !== undefined) entry.minVramBytes = minVramBytes;
  if (record !== null && typeof record.downloaded === "boolean") {
    entry.downloaded = record.downloaded;
  }
  return entry;
}

/**
 * Catalogue entries from a `list -r -j` payload: the `registry` array (or tag→entry map) it
 * carries beside the local models. `undefined` when the payload carries no registry listing
 * at all (an older binary), so the caller can fall back to the text listing.
 */
function parseCatalogueJson(value: unknown): CatalogueEntry[] | undefined {
  const record = recordOf(value);
  let values: unknown[] | undefined;
  if (Array.isArray(value)) {
    values = value;
  } else if (record !== null && "registry" in record) {
    const registry = record.registry;
    const registryRecord = recordOf(registry);
    values = Array.isArray(registry)
      ? registry
      : registryRecord === null
        ? undefined
        : Object.entries(registryRecord).map(([tag, entry]) => ({
            tag,
            ...(recordOf(entry) ?? {}),
          }));
  }
  if (values === undefined) return undefined;
  const entries: CatalogueEntry[] = [];
  for (const item of values) {
    if (entries.length >= MAX_CATALOGUE_ENTRIES) break;
    const entry = catalogueEntryFromValue(item);
    if (entry !== null) entries.push(entry);
  }
  return entries;
}

/**
 * Catalogue entries from `list -r` text: under "Available models:", one `tag size desc` line
 * per pullable entry, with `[downloaded]` marking those already on this machine.
 */
function parseCatalogueText(text: string): CatalogueEntry[] {
  const entries: CatalogueEntry[] = [];
  let available = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("Available models")) {
      available = true;
      continue;
    }
    if (!available) continue;
    const match = line.match(/^(\S+)\s+(\d+(?:\.\d+)?)\s*GB\b\s*(.*)$/);
    if (match === null) continue;
    const [, tag, gb, rest = ""] = match;
    if (tag === undefined || gb === undefined) continue;
    if (isDraftSidecar(tag, undefined)) continue;
    const downloaded = rest.includes("[downloaded]");
    const description = rest.replace("[downloaded]", "").trim();
    const entry: CatalogueEntry = { engine: ENGINE_ID, tag: tag.slice(0, 128), downloaded };
    const sizeBytes = gbToBytes(Number(gb));
    if (sizeBytes !== undefined) entry.sizeBytes = sizeBytes;
    const quantVariant = quantVariantOf(tag);
    if (quantVariant !== undefined) entry.quantVariant = quantVariant;
    if (description !== "") entry.description = description.slice(0, 512);
    entries.push(entry);
    if (entries.length >= MAX_CATALOGUE_ENTRIES) break;
  }
  return entries;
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

  /**
   * The saved idle-unload flag for this daemon start, when the profile sets one: upstream
   * unloads the resident model after this many idle seconds (`0` = never) while the daemon
   * stays up. Unset passes nothing, so the owner's own Hipfire configuration still governs.
   */
  function idleTimeoutArgs(profile?: EngineProfile): string[] {
    if (profile?.engine !== ENGINE_ID || profile.idleTimeoutSeconds === undefined) return [];
    return ["--idle-timeout", String(profile.idleTimeoutSeconds)];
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

  /**
   * What the daemon itself says is resident: `/health` carries the loaded `model`, the
   * async `loading_model` and the served `n_ctx` (detailed shape only — a keyed serve
   * answers minimal liveness without model detail, which gates nothing here). A refused
   * connection reads `down` (nothing can be resident); anything unparsable stays unknown.
   */
  type DaemonResidency =
    | { kind: "down" }
    | {
        kind: "detailed";
        statusOk: boolean;
        model?: string;
        loadingModel?: string;
        contextLength?: number;
      };

  async function daemonResidency(signal?: AbortSignal): Promise<DaemonResidency | undefined> {
    if (!loopback) return undefined;
    let response: Response;
    try {
      response = await fetchFn(`${base}/health`, signal ? { signal } : undefined);
    } catch {
      return { kind: "down" };
    }
    let value: unknown;
    try {
      value = (await response.json()) as unknown;
    } catch {
      return undefined;
    }
    const record = recordOf(value);
    if (record === null) return undefined;
    const detailed =
      "token" in record ||
      "model" in record ||
      "loading_model" in record ||
      "n_ctx" in record ||
      "native" in record;
    if (!detailed) return undefined;
    const status = stringOf(record.status);
    const nCtx = numberOf(record.n_ctx);
    const model = stringOf(record.model);
    const loadingModel = stringOf(record.loading_model);
    return {
      kind: "detailed",
      statusOk: response.ok && (status === "ok" || status === undefined),
      ...(model !== undefined ? { model } : {}),
      ...(loadingModel !== undefined ? { loadingModel } : {}),
      ...(nCtx !== undefined && nCtx > 0 ? { contextLength: Math.trunc(nCtx) } : {}),
    };
  }

  function basenameOf(path: string): string {
    const parts = path.split("/");
    return parts[parts.length - 1] ?? path;
  }

  /** Whether a daemon-reported tag/path names this listed model (tag, store path, or file). */
  function matchesResidency(model: ModelInfo, needle: string | undefined): boolean {
    if (needle === undefined) return false;
    const file = model.storePath === undefined ? undefined : basenameOf(model.storePath);
    return (
      needle === model.modelId ||
      needle === model.storePath ||
      basenameOf(needle) === model.modelId ||
      (file !== undefined && basenameOf(needle) === file)
    );
  }

  /**
   * Overlay daemon residency on a store listing: the resident model reads loaded (with its
   * served context), a loading one starting, and — when the daemon answers or is down —
   * every other stored model unloaded. No detailed answer leaves states untouched.
   */
  function withDaemonState(
    models: ModelInfo[],
    residency: DaemonResidency | undefined,
  ): ModelInfo[] {
    if (residency === undefined) return models;
    for (const model of models) {
      if (residency.kind === "down") {
        model.state = "unloaded";
        continue;
      }
      if (matchesResidency(model, residency.model)) {
        model.state = residency.statusOk ? "loaded" : "starting";
        if (residency.contextLength !== undefined) {
          model.contextLength = residency.contextLength;
        }
      } else if (matchesResidency(model, residency.loadingModel)) {
        model.state = "starting";
      } else if (residency.statusOk) {
        model.state = "unloaded";
      }
    }
    return models;
  }

  async function residentMatches(model: ModelInfo, signal?: AbortSignal): Promise<boolean> {
    const residency = await daemonResidency(signal);
    return (
      residency?.kind === "detailed" &&
      residency.statusOk &&
      matchesResidency(model, residency.model)
    );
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

  /**
   * The CLI's own store listing, JSON first: the host binary in binary mode, or `docker exec`
   * in the Radium container (whose store the HTTP list cannot see whole — it names only what
   * the daemon serves, with no sizes). `undefined` when no CLI answers, so HTTP still backs
   * detection and listing on a bare daemon.
   */
  async function listFromCli(signal?: AbortSignal): Promise<ModelInfo[] | undefined> {
    const binary = binaryPath();
    let result: ProcessOutcome;
    if (binary !== null) {
      result = await resolved.process.run(binary, [...LIST_ARGS], { signal });
    } else if (await containerExists(signal)) {
      result = await runner.run(["exec", CONTAINER_NAME, "hipfire", ...LIST_ARGS], { signal });
    } else {
      return undefined;
    }
    appendBoundedLines(logLines, result.stderr);
    if (result.exitCode !== 0) return undefined;
    return parseListOutput(result.stdout);
  }

  /**
   * One remote-listing invocation in the same transport as the store listing (host binary, else
   * `docker exec` in the Radium container). `undefined` when no CLI answers or the run fails, so
   * a machine without a working Hipfire simply reports no catalogue.
   */
  async function runRemoteList(args: string[], signal?: AbortSignal): Promise<string | undefined> {
    try {
      const binary = binaryPath();
      let result: ProcessOutcome;
      if (binary !== null) {
        result = await resolved.process.run(binary, args, { signal });
      } else if (await containerExists(signal)) {
        result = await runner.run(["exec", CONTAINER_NAME, "hipfire", ...args], { signal });
      } else {
        return undefined;
      }
      appendBoundedLines(logLines, result.stderr);
      return result.exitCode === 0 ? result.stdout : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The pullable registry this machine's Hipfire resolves tags through, read live: JSON first
   * (`list -r -j` carries each entry's size, quant, and downloaded flag), text as the fallback
   * for binaries whose JSON carries no registry array. Draft sidecar tags are excluded — the
   * base model's own pull already fetches them.
   */
  async function catalogue(signal?: AbortSignal): Promise<CatalogueEntry[]> {
    assertLoopback();
    const jsonText = await runRemoteList([...REMOTE_LIST_ARGS], signal);
    if (jsonText !== undefined) {
      try {
        const parsed = parseCatalogueJson(JSON.parse(jsonText.trim()) as unknown);
        if (parsed !== undefined) return parsed;
      } catch {
        // Malformed JSON: fall through to the text listing below.
      }
    }
    const text = await runRemoteList([...REMOTE_LIST_TEXT_ARGS], signal);
    return text === undefined ? [] : parseCatalogueText(text);
  }

  /**
   * What the daemon loaded the resident model with, from `/stats` (`loaded_config`) when the
   * running build answers it: the KV mode and the served context. Older daemons 404 here and
   * report nothing — the estimate then keeps its defaults rather than inventing a mode.
   */
  async function daemonLoadedConfig(
    signal?: AbortSignal,
  ): Promise<{ kvMode?: string; maxSeq?: number } | undefined> {
    if (!loopback) return undefined;
    const response = await fetchJson(fetchFn, `${base}/stats`, { signal });
    if (!response.ok) return undefined;
    const loaded = recordOf(recordOf(response.value)?.loaded_config);
    if (loaded === null) return undefined;
    const kvMode = kvModeToken(loaded.kv_mode) ?? kvModeToken(loaded.kv);
    const maxSeq = numberOf(loaded.max_seq);
    return {
      ...(kvMode !== undefined ? { kvMode } : {}),
      ...(maxSeq !== undefined && maxSeq > 0 ? { maxSeq: Math.trunc(maxSeq) } : {}),
    };
  }

  async function list(signal?: AbortSignal): Promise<ModelInfo[]> {
    assertLoopback();
    let models: ModelInfo[] | undefined;
    try {
      models = await listFromCli(signal);
    } catch {
      // CLI unavailable: fall back to the daemon's OpenAI-compatible listing below.
    }
    models ??= await listFromHttp(signal);
    const stated = withDaemonState(models, await daemonResidency(signal));
    // The resident model's KV mode/context are daemon truth where it reports them (`/stats`
    // loaded config); they size its footprint estimate instead of the generic defaults.
    const resident = stated.find((model) => model.state === "loaded");
    if (
      resident !== undefined &&
      (resident.kvCacheDtype === undefined || resident.contextLength === undefined)
    ) {
      const loaded = await daemonLoadedConfig(signal).catch(() => undefined);
      if (loaded?.kvMode !== undefined && resident.kvCacheDtype === undefined) {
        resident.kvCacheDtype = loaded.kvMode;
      }
      if (loaded?.maxSeq !== undefined && resident.contextLength === undefined) {
        resident.contextLength = loaded.maxSeq;
      }
    }
    return stated;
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
          // A saved idle timeout rides the serve command (the image default is a bare
          // `serve`); unset launches the image exactly as before. An already-created
          // container keeps the command it was created with until it is recreated.
          ...(idleTimeoutArgs(profile).length > 0 ? ["serve", ...idleTimeoutArgs(profile)] : []),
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
      const child = resolved.spawnOwned(binary, [...DAEMON_ARGS, ...idleTimeoutArgs(profile)]);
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
    const signal = options?.signal;
    const known =
      (await inspect(modelId, signal).catch(() => null)) ??
      makeHipfireModel(modelId, undefined, "unknown");
    if (known.state === "loaded") return known;
    if (known.state === "starting") {
      // Already loading (pre-warm or a switch in flight): wait for residency, do not queue
      // a second switch behind it.
      await pollUntil(() => residentMatches(known, signal), resolved.now, LOAD_WAIT_MS, 500);
      const settled = await inspect(modelId, signal).catch(() => null);
      if (settled?.state === "loaded") return settled;
    }
    // The daemon switches its resident model when a chat request names a different installed
    // model, so a one-token probe is the load (the same shape Ollama's keep-alive load uses).
    // An uninstalled name answers 404; a refused admission or bad load answers 400/500 with
    // the engine's own words in the body.
    const probe = await fetchJson(fetchFn, `${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: modelId,
        messages: [{ role: "user", content: "hi" }],
        max_tokens: 1,
        stream: false,
        chat_template_kwargs: { enable_thinking: false },
      }),
      ...(signal ? { signal } : {}),
    });
    if (!probe.ok) {
      const detail = httpErrorDetail(probe);
      if (probe.status === 404) throw new LocalAiError("LOCAL_AI_UNSUPPORTED", detail);
      if (probe.status === 0 || probe.status === 503) {
        throw new LocalAiError("LOCAL_AI_ENGINE_UNAVAILABLE", detail);
      }
      throw new LocalAiError("LOCAL_AI_FAILED", detail);
    }
    const info = (await inspect(modelId, signal).catch(() => null)) ?? known;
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

    catalogue,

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
        // An unknown-model refusal is a registry/format limit, not a failed download.
        const unsuitable =
          combined.includes("rocm") ||
          combined.includes("unsupported gpu/arch") ||
          combined.includes("unknown model");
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
      // Upstream `rm` confirms on stdin unless `-y`; the Worker's stdin is closed, so without
      // the flag it reads EOF, prints "cancelled", and exits 0 having deleted nothing.
      const result = await runCli(
        [...REMOVE_ARGS, modelId, "-y"],
        options?.signal,
        options?.profile,
      );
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
