import { homedir } from "node:os";
import { join } from "node:path";

import { resolveDeps } from "../defaults.js";
import { errorDetailFromText, LocalAiError } from "../errors.js";
import { readHipfireHeader, type HipfireHeader } from "./hipfire-header.js";
import type {
  CatalogueEntry,
  EngineAdapter,
  EngineDetection,
  EngineProfile,
  HipfireFit,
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
  offlineDockerDaemon,
  reportOperationProgress,
  startDockerDaemon,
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
 * them in one place. Hipfire has no manual eviction endpoint, so a model stop restarts
 * the managed service without prewarming. A profile may instead select
 * Docker mode (`runMode: "docker"`): one Radium-managed container from the published Hipfire
 * image (ROCm device passthrough, loopback publish) serves the same HTTP API, and pull/remove
 * execute inside it. A failed pull or remove never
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
 * it answers (`/stats` loaded config / load summary), never guessed. Saved serve settings
 * (`contextLength` → `--max-seq`, `kvCacheDtype` → `--kv-mode`, `idleTimeoutSeconds` →
 * `--idle-timeout`) are start-time process properties: a load whose desired argv differs
 * from the signature this process last started with restarts the daemon (or recreates the
 * Radium container, volumes untouched) to apply them, while a matching or unset load
 * never restarts anything.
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

/**
 * A daemon-reported KV mode token, bounded for reporting; anything unreadable stays unknown.
 * Current builds report the load-summary `kv` facet as prose (`fp8 (vmm backend,
 * automatic)`, `K=fwht2 V=q8`): the first layout token is the mode, a split pair whose
 * axes agree collapses to that token, and a differing pair keeps both axes as the
 * composite `k+v` the estimator sizes — the daemon allocates the two axes at their
 * own sizes, so discarding either half understates the cache it actually holds.
 */
function kvModeToken(value: unknown): string | undefined {
  const mode = typeof value === "string" ? value : stringOf(recordOf(value)?.mode);
  if (mode === undefined) return undefined;
  const text = mode.trim().toLowerCase();
  if (text === "") return undefined;
  const split = /^k=\S+\s+v=\S+/.exec(text);
  if (split !== null) {
    const [kToken, vToken] = text.split(/\s+/).map((part) => part.slice(2));
    if (kToken === undefined || vToken === undefined) return undefined;
    return kToken === vToken && !/^(fwht|turbo|asym)/.test(kToken)
      ? kToken.slice(0, 32)
      : `${kToken.slice(0, 15)}+${vToken.slice(0, 15)}`;
  }
  const token = text.split(/[\s(]/)[0];
  return token === undefined || token === "" ? undefined : token.slice(0, 32);
}

/**
 * The served context and trained maximum a load summary states: a bare number, or the
 * current facet prose (`262144 (auto: min(model 262144, card 504465))`) whose leading
 * integer is the admitted context and whose `model N` detail is the trained maximum.
 */
function loadSummaryContext(value: unknown): { context?: number; trained?: number } {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? { context: Math.trunc(value) } : {};
  }
  if (typeof value !== "string") return {};
  const parseCount = (text: string | undefined): number | undefined => {
    if (text === undefined) return undefined;
    const parsed = Number(text.replaceAll(",", ""));
    return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
  };
  const context = parseCount(/^(\d[\d,]*)/.exec(value.trim())?.[1]);
  const trained = parseCount(/model\s+(\d[\d,]*)/.exec(value)?.[1]);
  return {
    ...(context !== undefined ? { context } : {}),
    ...(trained !== undefined ? { trained } : {}),
  };
}

/** Whole-cache KV modes `hipfire serve --kv-mode` accepts across builds (legacy spellings normalized). */
const SERVE_KV_MODES = new Set(["q8", "fp8", "bf16", "f32", "f16", "fwht4", "fwht3", "fwht2"]);

/**
 * The `--kv-mode` value a saved profile carries to the serve argv, or `undefined` when the
 * profile sets none (or only a spelling no Hipfire build accepts — passing that would fail
 * the spawn over a value the dialog never offered). Legacy `asymN`/`turboN` spellings map
 * to their `fwhtN` successors; bare `turbo` is `fwht3`.
 */
function serveKvMode(value: string | undefined): string | undefined {
  const token = value?.trim().toLowerCase();
  if (token === undefined || token === "" || token === "auto") return undefined;
  if (token === "fp16") return "bf16";
  if (token === "q8_0" || token === "int8") return "q8";
  const legacy = /^(?:asym|turbo)([234])$/.exec(token);
  if (legacy !== null) return `fwht${legacy[1]}`;
  if (token === "turbo") return "fwht3";
  return SERVE_KV_MODES.has(token) ? token : undefined;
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

/**
 * Overlay a resident entry's load-summary facts onto its model: the KV mode it loaded
 * with, the served context, and the trained maximum (current shapes are facet prose;
 * see {@link loadSummaryContext}). Older summaries state the admitted context only
 * inside the one-line `line` facet.
 */
function applyLoadSummary(model: ModelInfo, entryRecord: Record<string, unknown> | null): void {
  if (entryRecord === null) return;
  const served = numberOf(recordOf(entryRecord.meta)?.n_ctx);
  if (served && Number.isSafeInteger(served) && served > 0) model.contextLength = served;
  const loadSummary = recordOf(entryRecord.load_summary);
  if (loadSummary === null) return;
  const kvMode = kvModeToken(loadSummary.kv);
  if (kvMode !== undefined) model.kvCacheDtype = kvMode;
  const summaryContext = loadSummaryContext(loadSummary.context);
  if (summaryContext.context !== undefined) model.contextLength = summaryContext.context;
  if (summaryContext.trained !== undefined) model.trainedMaxContext = summaryContext.trained;
  if (model.contextLength === undefined && typeof loadSummary.line === "string") {
    const lineContext = /context:\s*(\d[\d,]*)/.exec(loadSummary.line);
    const parsed =
      lineContext?.[1] === undefined ? undefined : Number(lineContext[1].replaceAll(",", ""));
    if (parsed !== undefined && Number.isInteger(parsed) && parsed > 0) {
      model.contextLength = parsed;
    }
  }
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
    applyLoadSummary(model, entryRecord);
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

type LocalProjection = { fit: HipfireFit; trainedMaxContext?: number };

function boundedContext(value: unknown, maximum: number): number | undefined {
  const count = numberOf(value);
  if (count && Number.isSafeInteger(count) && count > 0 && count <= maximum) return count;
  return undefined;
}

/** Only consume a local, matching fit-1 projection. The CLI also emits JSON on refusal. */
function parseFit(stdout: string, modelId: string): LocalProjection | undefined {
  const report = recordOf(JSON.parse(stdout));
  const model = recordOf(report?.model);
  if (report?.schema !== "hipfire-fit-1" || report.input !== modelId || model?.installed !== true)
    return;
  const plan = recordOf(report.plan);
  const projection = recordOf(plan?.projection);
  if (!projection) return;
  const weights = numberOf(projection.weights);
  const scratch = numberOf(projection.scratch);
  const rounding = numberOf(projection.page_rounding);
  const bytesPerToken = numberOf(projection.bytes_per_token);
  const kvMode = kvModeToken(projection.kv_mode);
  const contextLength = boundedContext(plan?.max_seq, 1_048_576);
  if (!weights || scratch === undefined || rounding === undefined || !bytesPerToken || !kvMode)
    return;
  const baseBytes = weights + scratch + rounding;
  if (
    ![weights, scratch, rounding, baseBytes, bytesPerToken].every(
      (n) => Number.isSafeInteger(n) && n >= 0,
    )
  )
    return;
  const fit: HipfireFit = { baseBytes, bytesPerToken, kvMode };
  if (contextLength) fit.contextLength = contextLength;
  return { fit, trainedMaxContext: boundedContext(projection.model_ctx, 10_000_000) };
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
  const fits = new Map<
    string,
    { expires: number; projection?: LocalProjection; header?: HipfireHeader }
  >();
  let ownedChild: OwnedChild | undefined;
  let lastInventory: ModelInfo[] = [];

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
   * The serve argv a saved profile carries to this daemon start: `--max-seq` from the
   * chosen context, `--kv-mode` from the chosen KV precision, `--idle-timeout` from the
   * saved idle-unload seconds (`0` = never). Unset fields pass nothing, so the owner's own
   * Hipfire configuration governs exactly as before. Every value is a start-time process
   * property — changing any of them takes effect only on the next (re)start.
   */
  function serveArgsForProfile(profile?: EngineProfile): string[] {
    if (profile?.engine !== ENGINE_ID) return [];
    const args: string[] = [];
    if (profile.contextLength !== undefined) {
      args.push("--max-seq", String(Math.trunc(profile.contextLength)));
    }
    const kvMode = serveKvMode(profile.kvCacheDtype);
    if (kvMode !== undefined) args.push("--kv-mode", kvMode);
    if (profile.idleTimeoutSeconds !== undefined) {
      args.push("--idle-timeout", String(profile.idleTimeoutSeconds));
    }
    return args;
  }

  /**
   * The serve argv signature this Worker process last started the binary daemon / the
   * Docker container with. `undefined` means this process has started neither (a daemon
   * or container someone else started carries unknown settings, so any desired argv
   * differs and the next load restarts to apply); a signature is remembered only for
   * starts this process made.
   */
  let appliedBinaryServeArgs: string | undefined;
  let appliedDockerServeArgs: string | undefined;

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
    const probe = await fetchJson(fetchFn, `${base}/health`, { signal });
    if (probe.status === 404) return fetchOk(fetchFn, `${base}/v1/models`, signal);
    return probe.ok;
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

  /** The model name the daemon currently reports resident, when it reports one (for restart pre-warm). */
  async function residentModelName(signal?: AbortSignal): Promise<string | undefined> {
    const residency = await daemonResidency(signal).catch(() => undefined);
    return residency?.kind === "detailed" ? residency.model : undefined;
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
    // The HTTP frontend can still list models while the inference process is down.
    if (models.ok && (await health(signal))) {
      return availableDetection(stringOf(recordOf(models.value)?.version));
    }
    // A stopped managed container still exists on disk and may coexist with a host CLI.
    const offline = await offlineDockerDaemon(runner, CONTAINER_NAME, signal);
    if (offline)
      return { engine: ENGINE_ID, available: false, reason: offline, unloadSupport: "stop-mapped" };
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
    // A pulled image can be started, but it is not a serving endpoint.
    const docker = await runner.available(signal).catch(() => ({ ok: false }));
    if (docker.ok && (await dockerImagePresent(runner, DOCKER_DEFAULT_IMAGE, { signal }))) {
      return {
        engine: ENGINE_ID,
        available: false,
        reason: "docker-stopped",
        unloadSupport: "stop-mapped",
      };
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
  async function listFromCli(
    resident: string | undefined,
    signal?: AbortSignal,
  ): Promise<ModelInfo[] | undefined> {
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
    const models = parseListOutput(result.stdout);
    // Spend the first bounded probe on the resident even when it is late in the listing.
    const active = models.find((model) => matchesResidency(model, resident));
    const priority = active ? [active, ...models.filter((model) => model !== active)] : models;
    await enrichSizing(priority, binary, signal);
    return models;
  }

  async function enrichSizing(models: ModelInfo[], binary: string | null, signal?: AbortSignal) {
    // Bound work per inventory refresh, including on builds without `fit`. Never
    // download headers or pass arbitrary paths from the daemon to the CLI.
    const now = resolved.now();
    let remaining = 2;
    for (const model of models) {
      if (!model.sizeBytes) continue;
      const key = JSON.stringify([binary, model.modelId, model.storePath, model.sizeBytes]);
      let cached = fits.get(key);
      if (!cached || cached.expires <= now) {
        if (!remaining || signal?.aborted) continue;
        remaining--;
        const [projection, header] = await Promise.all([
          /^[a-z0-9][a-z0-9._:-]{0,127}$/i.test(model.modelId)
            ? localFit(binary, model.modelId, signal).catch(() => undefined)
            : undefined,
          model.storePath
            ? readHipfireHeader(
                model.storePath,
                binary === null ? { runner, name: CONTAINER_NAME } : undefined,
                signal,
              ).catch(() => undefined)
            : undefined,
        ]);
        cached = { expires: now + 300_000, projection, header };
        fits.set(key, cached);
      }
      if (cached.projection) {
        model.hipfireFit = { ...cached.projection.fit };
        if (cached.projection.trainedMaxContext)
          model.trainedMaxContext = cached.projection.trainedMaxContext;
      }
      if (cached.header) {
        model.kv = { ...cached.header.kv };
        model.trainedMaxContext ??= cached.header.trainedMaxContext;
      }
    }
    for (const [key, cached] of fits) {
      if (cached.expires <= now) fits.delete(key);
    }
  }

  async function localFit(binary: string | null, modelId: string, signal?: AbortSignal) {
    const args = ["fit", modelId, "--no-fetch", "-j"];
    const deadline = AbortSignal.timeout(3000);
    const options = { signal: signal ? AbortSignal.any([signal, deadline]) : deadline };
    const result =
      binary === null
        ? await runner.run(["exec", CONTAINER_NAME, "hipfire", ...args], options)
        : await resolved.process.run(binary, args, options);
    return parseFit(result.stdout, modelId);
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

  /**
   * The CLI store listing carries no load facts, so a resident still missing its KV
   * mode, served context, or trained maximum reads them from its HTTP `/v1/models`
   * entry (the one entry carrying meta/load_summary) — daemon truth for this load,
   * learned into persisted facts by the manager like the `/stats` read in `list`.
   */
  async function withResidentHttpFacts(models: ModelInfo[], signal?: AbortSignal): Promise<void> {
    const enriched = models.find((model) => model.state === "loaded");
    if (enriched === undefined) return;
    const missing =
      enriched.kvCacheDtype === undefined ||
      enriched.contextLength === undefined ||
      enriched.trainedMaxContext === undefined;
    if (!missing) return;
    const httpModels = await listFromHttp(signal).catch(() => undefined);
    const match = httpModels?.find(
      (entry) =>
        matchesResidency(enriched, entry.modelId) ||
        (entry.storePath !== undefined && entry.storePath === enriched.storePath),
    );
    if (match === undefined) return;
    if (enriched.kvCacheDtype === undefined && match.kvCacheDtype !== undefined) {
      enriched.kvCacheDtype = match.kvCacheDtype;
    }
    if (enriched.contextLength === undefined && match.contextLength !== undefined) {
      enriched.contextLength = match.contextLength;
    }
    if (enriched.trainedMaxContext === undefined && match.trainedMaxContext !== undefined) {
      enriched.trainedMaxContext = match.trainedMaxContext;
    }
  }

  async function list(signal?: AbortSignal): Promise<ModelInfo[]> {
    assertLoopback();
    const residency = await daemonResidency(signal);
    let models: ModelInfo[] | undefined;
    try {
      models = await listFromCli(
        residency?.kind === "detailed" ? residency.model : undefined,
        signal,
      );
    } catch {
      // CLI unavailable: fall back to the daemon's OpenAI-compatible listing below.
    }
    if (!models) {
      try {
        models = await listFromHttp(signal);
      } catch (error) {
        if (!lastInventory.length || signal?.aborted) throw error;
        return lastInventory.map((model) => ({ ...model, state: "unknown" }));
      }
    }
    // Cache store facts before the live overlay mutates them. A successful empty list clears it.
    lastInventory = models.map((model) => ({ ...model }));
    const stated = withDaemonState(models, residency);
    // The load summary states the resolved KV layout (a split pair included); read it
    // before the `/stats` preset echo so the resolved layout wins when both are present.
    await withResidentHttpFacts(stated, signal).catch(() => undefined);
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
   * Launch the Radium Docker container with upstream's ROCm passthrough and volumes,
   * carrying saved serve settings and prewarming only a requested model. Models
   * persist in the profile store root bind-mounted at the engine's models path when one
   * is set, else named volumes that uninstall never removes.
   */
  async function launchDockerContainer(
    profile?: EngineProfile,
    signal?: AbortSignal,
    prewarmModelId?: string,
  ): Promise<void> {
    const host = profile?.engine === ENGINE_ID ? profile.bindHost : undefined;
    const publishHost = host !== undefined && host.trim() !== "" ? host.trim() : "127.0.0.1";
    const models =
      profile?.engine === ENGINE_ID && profile.storeRoot !== undefined
        ? `${profile.storeRoot}:/home/hipfire/.hipfire/models`
        : `${MODELS_VOLUME}:/home/hipfire/.hipfire/models`;
    const serveArgs = serveArgsForProfile(profile);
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
        // A pre-warm model (the load's target, or the model resident before a recreate)
        // rides the serve positional so a Radium-caused restart restores the owner's
        // model instead of Hipfire's configured default.
        "serve",
        prewarmModelId ?? "--no-prewarm",
        ...serveArgs,
      ],
      { signal },
    );
    if (result.exitCode !== 0) {
      throw new LocalAiError(dockerFailureCode(result, "LOCAL_AI_ENGINE_UNAVAILABLE"));
    }
    appliedDockerServeArgs = JSON.stringify(serveArgs);
  }

  /** Recreate the Radium container (models/config/kernel volumes untouched) to apply saved serve settings. */
  async function recreateDockerContainer(
    profile?: EngineProfile,
    signal?: AbortSignal,
    prewarmModelId?: string,
  ): Promise<void> {
    await runner.stopContainer(CONTAINER_NAME, { signal }).catch(() => undefined);
    await runner.removeContainer(CONTAINER_NAME, { signal }).catch(() => undefined);
    appliedDockerServeArgs = undefined;
    await launchDockerContainer(profile, signal, prewarmModelId);
  }

  /**
   * Ensure the Docker-mode container serves: already healthy (restarting it only when
   * saved serve settings differ from the signature this process launched it with — a
   * container created before a setting was saved keeps its creation command until
   * recreated), else start the existing container under the same rule, else launch it.
   */
  async function ensureServingDocker(
    profile?: EngineProfile,
    signal?: AbortSignal,
    prewarmModelId?: string,
    recovery?: "start" | "restart",
  ): Promise<void> {
    const desired = serveArgsForProfile(profile);
    const desiredSig = JSON.stringify(desired);
    if (await health(signal)) {
      if (recovery || desired.length === 0 || appliedDockerServeArgs === desiredSig) return;
      // Preserve residency across the recreate: pre-warm the operation's model when
      // one is named, else whoever is resident now — never Hipfire's default model.
      const prewarm = prewarmModelId ?? (await residentModelName(signal).catch(() => undefined));
      await recreateDockerContainer(profile, signal, prewarm);
    } else if (await containerExists(signal)) {
      if (!recovery && desired.length > 0 && appliedDockerServeArgs !== desiredSig) {
        await recreateDockerContainer(profile, signal, prewarmModelId);
      } else {
        await startDockerDaemon(runner, CONTAINER_NAME, recovery ?? "start", signal);
      }
    } else {
      const image =
        profile?.engine === ENGINE_ID
          ? (profile.image ?? DOCKER_DEFAULT_IMAGE)
          : DOCKER_DEFAULT_IMAGE;
      if (recovery && !(await dockerImagePresent(runner, image, { signal }))) {
        throw new LocalAiError("LOCAL_AI_ENGINE_UNAVAILABLE");
      }
      await launchDockerContainer(profile, signal, prewarmModelId);
    }
    const ready = await pollUntil(() => health(signal), resolved.now, DOCKER_START_TIMEOUT_MS);
    if (!ready) throw new LocalAiError("LOCAL_AI_ENGINE_UNAVAILABLE");
  }

  /** Spawn the owned binary daemon with the profile's saved serve settings, remembering the applied signature. */
  function spawnBinaryDaemon(
    binary: string,
    profile?: EngineProfile,
    prewarmModelId?: string,
  ): void {
    const serveArgs = serveArgsForProfile(profile);
    const child = resolved.spawnOwned(binary, [
      ...DAEMON_ARGS,
      prewarmModelId ?? "--no-prewarm",
      ...serveArgs,
    ]);
    ownedChild = child;
    appliedBinaryServeArgs = JSON.stringify(serveArgs);
    child.onExit(() => {
      if (ownedChild === child) {
        ownedChild = undefined;
        appliedBinaryServeArgs = undefined;
      }
    });
  }

  /**
   * Ensure something serves this engine: the Docker container in Docker mode, else the
   * binary daemon. A healthy binary daemon started with different serve settings is
   * restarted to apply the saved ones (its start-time flags govern idle unload, context
   * allocation, and KV precision); matching or unset settings never restart it.
   */
  async function ensureServing(
    profile?: EngineProfile,
    signal?: AbortSignal,
    prewarmModelId?: string,
  ): Promise<void> {
    if (profileRunMode(profile) === "docker") {
      await ensureServingDocker(profile, signal, prewarmModelId);
      return;
    }
    const desired = serveArgsForProfile(profile);
    const desiredSig = JSON.stringify(desired);
    let prewarm = prewarmModelId;
    if (await health(signal)) {
      if (desired.length === 0 || appliedBinaryServeArgs === desiredSig) return;
      // Preserve residency across the restart (see `ensureServingDocker`): capture
      // the resident model before stopping it, unless the operation named one.
      prewarm ??= await residentModelName(signal).catch(() => undefined);
      await stopDaemon(profile, signal);
      appliedBinaryServeArgs = undefined;
    }
    const binary = binaryPath();
    if (binary === null) throw new LocalAiError("LOCAL_AI_ENGINE_UNAVAILABLE");
    if (ownedChild === undefined) {
      spawnBinaryDaemon(binary, profile, prewarm);
    } else if (appliedBinaryServeArgs !== desiredSig) {
      await stopDaemon(profile, signal);
      spawnBinaryDaemon(binary, profile, prewarm);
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
    await ensureServing(options?.profile, options?.signal, modelId);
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

  /** Restart lazy containers in place. Older commands prewarm on every restart, so
   * rebuild those with the original local image and model mount, even after a Worker restart. */
  async function idleDockerDaemon(profile?: EngineProfile, signal?: AbortSignal) {
    const format = '{"cmd":{{json .Config.Cmd}},"image":{{json .Image}},"mounts":{{json .Mounts}}}';
    const result = await runner.run(["inspect", "-f", format, CONTAINER_NAME], { signal });
    if (result.exitCode !== 0) throw new LocalAiError("LOCAL_AI_ENGINE_UNAVAILABLE");
    const config = recordOf(JSON.parse(result.stdout));
    if (arrayOf(config?.cmd).includes("--no-prewarm")) {
      await startDockerDaemon(runner, CONTAINER_NAME, "restart", signal);
      return;
    }
    const image = stringOf(config?.image);
    const mount = arrayOf(config?.mounts)
      .map(recordOf)
      .find((entry) => entry?.Destination === "/home/hipfire/.hipfire/models");
    const storeRoot = mount?.Type === "bind" ? stringOf(mount.Source) : undefined;
    if (
      !image ||
      !/^sha256:[a-f0-9]{64}$/.test(image) ||
      (!storeRoot && mount?.Name !== MODELS_VOLUME)
    ) {
      throw new LocalAiError("LOCAL_AI_UNSUPPORTED");
    }
    await recreateDockerContainer(
      {
        ...(profile?.engine === ENGINE_ID ? profile : {}),
        engine: ENGINE_ID,
        runMode: "docker",
        image,
        storeRoot,
      },
      signal,
    );
  }

  /** Only restart a managed process. An external binary may have unrelated launch settings. */
  async function restartIdle(profile?: EngineProfile, signal?: AbortSignal): Promise<void> {
    const docker =
      profileRunMode(profile) === "docker" ||
      (!ownedChild && !binaryPath() && (await containerExists(signal)));
    if (docker) {
      await idleDockerDaemon(profile, signal);
    } else {
      const binary = binaryPath();
      if (!binary || !ownedChild) throw new LocalAiError("LOCAL_AI_UNSUPPORTED");
      await stopDaemon(profile, signal);
      spawnBinaryDaemon(binary, profile);
    }
    const ready = await pollUntil(
      () => health(signal),
      resolved.now,
      docker ? DOCKER_START_TIMEOUT_MS : START_TIMEOUT_MS,
    );
    if (!ready) throw new LocalAiError("LOCAL_AI_ENGINE_UNAVAILABLE");
  }

  async function unloadModel(modelId: string, options?: OperationOptions): Promise<ModelInfo> {
    const { profile, signal } = options ?? {};
    const info =
      lastInventory.find((model) => model.modelId === modelId) ??
      makeHipfireModel(modelId, undefined, "unknown");
    const before = await daemonResidency(signal);
    if (before?.kind !== "detailed" || !before.statusOk || before.loadingModel) {
      throw new LocalAiError("LOCAL_AI_ENGINE_UNAVAILABLE");
    }
    // A queued unload must not evict another request's newer resident.
    if (!matchesResidency(info, before.model)) return { ...info, state: "unloaded" };
    reportOperationProgress(options, "running");
    await restartIdle(profile, signal);
    const after = await daemonResidency(signal);
    if (after?.kind !== "detailed" || !after.statusOk || after.model || after.loadingModel) {
      throw new LocalAiError("LOCAL_AI_FAILED");
    }
    return { ...info, state: "unloaded" };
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
        lastInventory = [];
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
      lastInventory = lastInventory.filter((model) => model.modelId !== modelId);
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
      if (options?.dockerAction) {
        reportOperationProgress(options, "running");
        await ensureServingDocker(options.profile, options.signal, undefined, options.dockerAction);
      } else {
        await ensureServing(options?.profile, options?.signal);
      }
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
