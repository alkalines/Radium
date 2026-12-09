import type {
  LocalAiCapability,
  LocalAiEndpoint,
  LocalAiEngineReport,
  LocalAiModelReport,
  LocalAiOperationReport,
  LocalAiPreflight,
  LocalAiReport,
  LocalAiResolution,
  LocalAiSufficiency,
} from "contracts/local-ai/contract";
import {
  isLoopbackHost,
  LOCAL_AI_ENGINES,
  type CustomImageDeclaration,
  type LocalAiEngine,
} from "contracts/local-ai/profiles";

import type { RunState } from "../agentic/agent-status";

/**
 * Pure display helpers for the Local AI settings surface: byte/context formatting with labelled
 * unknowns, slug recipes for one-click Gateway registration, report-state to `RunState` mapping
 * (the one mapping at this data boundary, per the interface-design spec), and matching of the
 * Worker's bounded resolution/preflight results back to the command that asked for them.
 */

/** One RunState plus its text label, ready for `AgentStatus`. */
export type LocalAiStatus = { state: RunState; label: string };

const byteUnits = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"] as const;

/**
 * Compact byte size for tabular rendering (`10.0 GiB`). Missing or invalid sizes read as
 * "Unknown size" rather than a fabricated number, matching the preflight verdicts' labelled
 * unknowns.
 */
export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return "Unknown size";
  }
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < byteUnits.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${bytes} B` : `${value.toFixed(1)} ${byteUnits[unit]}`;
}

/** Token count for mono description lines (`8,192 tokens`); unknown counts are labelled. */
export function formatContextLength(tokens: number | null | undefined): string {
  if (tokens === null || tokens === undefined || !Number.isFinite(tokens) || tokens < 0) {
    return "unknown context";
  }
  return `${tokens.toLocaleString("en-US")} tokens`;
}

const sufficiencyLabels: Record<LocalAiSufficiency, string> = {
  fits_gpu: "Fits GPU",
  fits_with_offload: "Fits with RAM offload",
  insufficient_memory: "Not enough memory",
  insufficient_disk: "Not enough disk",
  engine_missing: "Engine missing",
  unsupported_format: "Unsupported format",
  unknown: "Unknown hardware",
};

/** Human label for a preflight sufficiency enum. */
export function sufficiencyLabel(sufficiency: LocalAiSufficiency): string {
  return sufficiencyLabels[sufficiency];
}

/**
 * Whether pulling against this verdict needs the explicit "Pull anyway" confirmation. Unknown
 * hardware never blocks a pull (the verdict degrades, it does not refuse); the hard
 * insufficiencies do, until the owner confirms.
 */
export function preflightNeedsPullAnyway(preflight: LocalAiPreflight): boolean {
  return (
    preflight.sufficiency === "insufficient_memory" ||
    preflight.sufficiency === "insufficient_disk" ||
    preflight.sufficiency === "engine_missing" ||
    preflight.sufficiency === "unsupported_format"
  );
}

/** Display names for engine ids, as the Worker reports them. */
export const localAiEngineLabels: Record<LocalAiEngine, string> = {
  "docker-model-runner": "Docker Model Runner",
  "vllm-docker": "vLLM (Docker)",
  ollama: "Ollama",
  hipfire: "Hipfire",
  "custom-image": "Custom image",
};

/** Display name for one engine id. */
export function engineDisplayName(engine: LocalAiEngine): string {
  return localAiEngineLabels[engine];
}

const capabilityLabels: Record<LocalAiCapability, string> = {
  chat: "Chat",
  embeddings: "Embeddings",
  "image-generation": "Image generation",
  ocr: "OCR",
  video: "Video",
};

/** Display label for one declared model capability. */
export function capabilityLabel(capability: LocalAiCapability): string {
  return capabilityLabels[capability];
}

/**
 * Gateway catalogue slug for a locally reported model: a slugification of the engine-reported
 * upstream id (tags and quant suffixes included as tokens, so variants stay distinct models).
 * Deterministic across Workers, which is what lets several Workers' offers load-balance under
 * one catalogue slug; the display name comes separately from the model.
 */
export function slugifyModelId(value: string): string {
  const slug = value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 256)
    .replace(/-+$/g, "");
  return slug.length > 0 ? slug : "model";
}

/** Catalogue slug for one upstream model id; `name` is only the fallback when the id is empty. */
export function modelSlugFor(upstreamId: string, name?: string): string {
  return slugifyModelId(upstreamId.trim() ? upstreamId : (name ?? ""));
}

/** Provider slug one Worker+engine registers under: `local-<engine>-<workerId prefix>`. */
export function providerSlugFor(engine: LocalAiEngine, workerId: string): string {
  return slugifyModelId(`local-${engine}-${workerId.slice(0, 8)}`);
}

/**
 * Global author for a registered local model: the upstream id's owner segment (`owner/repo`)
 * when it has one, else the engine's display name under a stable `local-ai` slug.
 */
export function authorForUpstream(
  upstreamId: string,
  engine: LocalAiEngine,
): { name: string; slug: string } {
  const owner = upstreamId.split("/")[0]?.trim() ?? "";
  if (owner && upstreamId.includes("/")) {
    return { name: owner, slug: slugifyModelId(owner) };
  }
  return { name: engineDisplayName(engine), slug: "local-ai" };
}

/** Engine availability as a RunState: available is ready, unavailable is idle (not failed). */
export function engineStatus(available: boolean): LocalAiStatus {
  return available
    ? { state: "succeeded", label: "Available" }
    : { state: "idle", label: "Unavailable" };
}

/** Model lifecycle state as a RunState, mapped once at this boundary. */
export function modelStatus(state: LocalAiModelReport["state"]): LocalAiStatus {
  switch (state) {
    case "loaded":
      return { state: "succeeded", label: "Loaded" };
    case "pulling":
      return { state: "executing", label: "Pulling" };
    case "starting":
      return { state: "executing", label: "Starting" };
    case "stopping":
      return { state: "executing", label: "Stopping" };
    case "removing":
      return { state: "executing", label: "Removing" };
    case "failed":
      return { state: "failed", label: "Failed" };
    case "unloaded":
      return { state: "idle", label: "Unloaded" };
    case "stopped":
      return { state: "idle", label: "Stopped" };
    case "unknown":
      return { state: "idle", label: "Unknown" };
  }
}

/** In-flight operation state as a RunState; pulls keep their own label while running. */
export function operationStatus(operation: LocalAiOperationReport): LocalAiStatus {
  switch (operation.state) {
    case "pending":
      return { state: "queued", label: "Queued" };
    case "running":
      return operation.kind === "pull"
        ? { state: "executing", label: "Pulling" }
        : { state: "executing", label: "Running" };
    case "succeeded":
      return { state: "succeeded", label: "Done" };
    case "failed":
      return { state: "failed", label: "Failed" };
  }
}

/** Whether an endpoint URL points at this machine only; unparseable URLs warn as non-loopback. */
export function endpointIsLoopback(url: string): boolean {
  try {
    return isLoopbackHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * The endpoint a model can register through: its own reported endpoint, else its engine's shared
 * endpoint. `null` unless it exists, speaks OpenAI-compatible, and carries a URL.
 */
export function registrationEndpoint(model: LocalAiModelReport): LocalAiEndpoint | null {
  const endpoint = model.endpoint;
  if (!endpoint || endpoint.kind !== "openai-compatible" || !endpoint.url) return null;
  return endpoint;
}

/** Whether a model may be offered for one-click registration (chat capability + endpoint). */
export function isRegisterable(model: LocalAiModelReport, engine?: LocalAiEngineReport): boolean {
  if (!model.capabilities.includes("chat")) return false;
  const endpoint = model.endpoint ?? engine?.endpoint;
  return endpoint?.kind === "openai-compatible" && Boolean(endpoint.url);
}

/**
 * The context a registration advertises: the endpoint's effective served context first, then the
 * model's reported effective context, then its trained maximum (never the maximum alone when an
 * effective value is known). `0` when nothing is reported, mirroring models.dev unknowns.
 */
export function effectiveContextFor(
  model: LocalAiModelReport,
  endpoint?: LocalAiEndpoint | null,
): number {
  return endpoint?.contextLength ?? model.contextLength ?? model.trainedMaxContext ?? 0;
}

/**
 * The resolution a dialog's resolve command produced: an exact `clientId` echo wins; otherwise
 * the latest result naming the same reference (older reports may not echo the id).
 */
export function latestResolution(
  resolutions: readonly LocalAiResolution[],
  clientId: string | null,
  reference: string,
): LocalAiResolution | null {
  if (clientId) {
    const byClient = [...resolutions].reverse().find((entry) => entry.clientId === clientId);
    if (byClient) return byClient;
  }
  const trimmed = reference.trim();
  if (!trimmed) return null;
  return [...resolutions].reverse().find((entry) => entry.reference === trimmed) ?? null;
}

/**
 * The preflight verdict for one check: an exact `clientId` echo wins; otherwise the latest
 * verdict for the same reference, variant, and context (a verdict sized for another context
 * never answers for this one).
 */
export function latestPreflight(
  preflights: readonly LocalAiPreflight[],
  sought: {
    clientId: string | null;
    reference: string;
    variantId?: string;
    contextLength?: number;
  },
): LocalAiPreflight | null {
  if (sought.clientId) {
    const byClient = [...preflights].reverse().find((entry) => entry.clientId === sought.clientId);
    if (byClient) return byClient;
  }
  const trimmed = sought.reference.trim();
  if (!trimmed) return null;
  return (
    [...preflights]
      .reverse()
      .find(
        (entry) =>
          entry.reference === trimmed &&
          (sought.variantId === undefined || entry.variantId === sought.variantId) &&
          (sought.contextLength === undefined || entry.contextLength === sought.contextLength),
      ) ?? null
  );
}

/** Every engine id in report order, for selects that must offer unavailable engines too. */
export const localAiEngineIds: LocalAiEngine[] = [...LOCAL_AI_ENGINES];

// ---------------------------------------------------------------------------------------------
// Per-model footprint estimate (mirrors packages/local-ai preflight.ts; pinned by tests both sides)
// ---------------------------------------------------------------------------------------------

/** Runtime-overhead multiplier on a KV-sized estimate; keep in sync with local-ai `preflight.ts`. */
export const ESTIMATE_OVERHEAD_MULTIPLIER = 1.15;
/** Fixed runtime overhead on a KV-sized estimate; keep in sync with local-ai `preflight.ts`. */
export const ESTIMATE_FIXED_OVERHEAD_BYTES = 512 * 1024 * 1024;

/** KV evidence a footprint estimate sizes from (layers × KV heads × head dim). */
export interface EstimateKvEvidence {
  layers: number;
  kvHeads: number;
  headDim: number;
}

/** One footprint estimate: exact band when KV evidence sizes it, labelled lower bound otherwise. */
export interface FootprintEstimate {
  minBytes?: number;
  /** `null` exactly in the weights-only unknown-range band. */
  maxBytes: number | null;
  known: boolean;
  kvBytes?: number;
}

/** Bytes per KV element for a cache dtype name; mirrors the Worker's conservative mapping. */
function kvDtypeMultiplier(kvCacheDtype: string | undefined): number {
  switch (kvCacheDtype?.trim().toLowerCase()) {
    case "fp8":
    case "q8_0":
      return 1;
    case "q4_0":
      return 0.5;
    default:
      return 2;
  }
}

/**
 * Estimate a model's memory footprint at a context length from its reported facts (weights size
 * and KV evidence): the same band the Worker's preflight computes before a pull, recomputed
 * here live as the inline configuration's context changes. Unknown weights stay unknown and a
 * missing KV term stays a weights-only lower bound — never a precise-looking number.
 */
export function estimateFootprint(input: {
  weightsBytes?: number;
  kv?: EstimateKvEvidence;
  contextLength?: number;
  kvCacheDtype?: string;
}): FootprintEstimate {
  if (input.weightsBytes === undefined) return { maxBytes: null, known: false };
  if (input.kv === undefined || input.contextLength === undefined || !(input.contextLength > 0)) {
    return { minBytes: input.weightsBytes, maxBytes: null, known: false };
  }
  const kvBytes = Math.ceil(
    input.contextLength *
      input.kv.layers *
      input.kv.kvHeads *
      input.kv.headDim *
      2 *
      kvDtypeMultiplier(input.kvCacheDtype),
  );
  const minBytes = input.weightsBytes + kvBytes;
  return {
    minBytes,
    maxBytes: Math.ceil(minBytes * ESTIMATE_OVERHEAD_MULTIPLIER) + ESTIMATE_FIXED_OVERHEAD_BYTES,
    known: true,
    kvBytes,
  };
}

/** One GPU a Worker report enumerates, behind the aggregate VRAM figure. */
export interface GpuDeviceFigure {
  index: number;
  name?: string;
  vendor?: string;
  vramTotalBytes?: number;
  vramUsedBytes?: number;
}

/** Machine memory figures a Worker report carries beside its engines/models. */
export interface LocalAiHardwareFigures {
  vramBytes?: number;
  freeRamBytes?: number;
  totalRamBytes?: number;
  /** Per-GPU figures when the host enumerated devices; absent degrades fit text to the aggregate. */
  devices?: GpuDeviceFigure[];
}

/** How an estimate sits against this machine's VRAM/RAM, as one plain line for the config row. */
export function footprintFitLine(
  estimate: FootprintEstimate,
  hardware: LocalAiHardwareFigures | undefined,
): string {
  const basis = estimate.maxBytes ?? estimate.minBytes;
  if (basis === undefined) return "Footprint unknown for this model";
  const size =
    estimate.known && estimate.maxBytes !== null
      ? `~${formatBytes(estimate.maxBytes)}`
      : `at least ${formatBytes(estimate.minBytes ?? basis)}`;
  if (hardware?.vramBytes === undefined) return `${size} estimated footprint`;
  if (basis <= hardware.vramBytes)
    return `${size} — fits this GPU's ${formatBytes(hardware.vramBytes)} VRAM`;
  const spill = basis - hardware.vramBytes;
  if (hardware.freeRamBytes !== undefined && basis <= hardware.vramBytes + hardware.freeRamBytes) {
    return `${size} — ~${formatBytes(spill)} would spill from VRAM to system RAM`;
  }
  if (hardware.freeRamBytes !== undefined) {
    const short = basis - hardware.vramBytes - hardware.freeRamBytes;
    return `${size} — exceeds VRAM + free RAM by ~${formatBytes(short)}`;
  }
  return `${size} — exceeds this GPU's ${formatBytes(hardware.vramBytes)} VRAM`;
}

/** VRAM pressure from loaded-model estimates: the shared band of (estimated used / total VRAM). */
export interface VramPressure {
  /** Sum of loaded models' estimate bases (max band, else the weights-only lower bound). */
  estimatedBytes: number;
  /** Percent of total VRAM, unclamped (over 100 means the estimates alone exceed the GPU). */
  percent: number;
  band: "normal" | "elevated" | "critical";
  /** Loaded models whose estimates could not be sized at all; the sum is then a lower bound. */
  unknownLoaded: number;
}

/**
 * Sum per-model estimate bases of loaded models against total VRAM. Bases come from
 * {@link estimateFootprint} (max band when KV-sized, else the lower bound); a loaded model with
 * no sized basis counts as unknown rather than zero, so the meter never understates silently.
 * `null` when total VRAM is unknown or nothing loaded could be sized.
 */
export function vramPressure(
  loadedBases: readonly (number | undefined)[],
  vramBytes: number | undefined,
): VramPressure | null {
  if (vramBytes === undefined || vramBytes <= 0) return null;
  let estimatedBytes = 0;
  let unknownLoaded = 0;
  for (const basis of loadedBases) {
    if (basis === undefined) unknownLoaded += 1;
    else estimatedBytes += basis;
  }
  if (estimatedBytes <= 0 && unknownLoaded === loadedBases.length) return null;
  const percent = (estimatedBytes / vramBytes) * 100;
  let band: VramPressure["band"] = "normal";
  if (percent >= 90) band = "critical";
  else if (percent >= 80) band = "elevated";
  return {
    estimatedBytes,
    percent,
    band,
    unknownLoaded,
  };
}

/** One model's serving-load cue: counts where the engine reports them, capacity where configured. */
export interface ConcurrencyCue {
  text: string;
  tone: "normal" | "elevated" | "critical";
}

/**
 * The concurrency line for a loaded model, from reported gauges plus configured capacity:
 * waiting requests and running-at-capacity are attention cues (words and colour), plain running
 * counts stay quiet, and a model with neither counts nor capacity shows no line at all — its
 * engine simply does not report load, and absence must not read as "idle".
 */
export function concurrencyCue(input: {
  activeRequests?: number;
  waitingRequests?: number;
  maxConcurrent?: number;
}): ConcurrencyCue | null {
  const { activeRequests, waitingRequests, maxConcurrent } = input;
  if (
    activeRequests === undefined &&
    waitingRequests === undefined &&
    maxConcurrent === undefined
  ) {
    return null;
  }
  if (waitingRequests !== undefined && waitingRequests > 0) {
    const running = activeRequests !== undefined ? `${activeRequests} running · ` : "";
    const capacity = maxConcurrent !== undefined ? ` (up to ${maxConcurrent} at once)` : "";
    return {
      text: `${running}${waitingRequests} waiting for a slot${capacity}`,
      tone: "elevated",
    };
  }
  if (activeRequests !== undefined && maxConcurrent !== undefined && maxConcurrent > 0) {
    const ratio = activeRequests / maxConcurrent;
    if (ratio >= 1) {
      return { text: `${activeRequests} running — at capacity`, tone: "critical" };
    }
    if (ratio >= 0.8) {
      return {
        text: `${activeRequests} running of ${maxConcurrent} slots`,
        tone: "elevated",
      };
    }
    return { text: `${activeRequests} running · up to ${maxConcurrent} at once`, tone: "normal" };
  }
  if (activeRequests !== undefined) {
    return { text: `${activeRequests} running`, tone: "normal" };
  }
  if (maxConcurrent !== undefined) {
    return { text: `Up to ${maxConcurrent} requests at once`, tone: "normal" };
  }
  return null;
}

/** One fixed error code in plain language: what happened, and the owner's next step. */
export interface LocalAiErrorDescription {
  title: string;
  detail: string;
}

/**
 * Plain-language description for every fixed local-AI error code, so a failure reads as a
 * sentence with a next step instead of a bare token like `LOCAL_AI_FAILED`. The raw code stays
 * available beside this text for support; the generic code says honestly that no engine output
 * was captured for the failure (when an excerpt exists the surface shows it in a pop-up instead).
 */
export function describeLocalAiError(code: string): LocalAiErrorDescription {
  switch (code) {
    case "LOCAL_AI_FAILED":
      return {
        title: "The engine failed without saying why",
        detail:
          "This Worker reported only a generic failure and captured no engine output for it. Check the model is still installed there, then try again; if it keeps failing, inspect the engine's logs on that machine.",
      };
    case "LOCAL_AI_ENGINE_UNAVAILABLE":
      return {
        title: "This engine isn't available on the Worker right now",
        detail:
          "The engine binary, service, or Docker is not reachable on that machine. Install or start it there (the backend's Install… pop-up explains the exact step), then try again.",
      };
    case "LOCAL_AI_UNSUPPORTED":
      return {
        title: "This engine doesn't support that here",
        detail:
          "No automated path exists for this step on this backend — it may need GPU hardware this Worker doesn't have. The backend's Install… or Configure… pop-up names any manual step instead.",
      };
    case "LOCAL_AI_VARIANT_MISSING":
      return {
        title: "That exact variant wasn't found",
        detail:
          "The chosen quantization or file is not published for this model, and Radium never substitutes a different one silently. Pick another variant and pull again.",
      };
    case "LOCAL_AI_DOWNLOAD_FAILED":
      return {
        title: "The download didn't finish",
        detail:
          "The pull could not complete — usually the network or the registry. Check the Worker's connection and try the pull again; anything already downloaded stays usable.",
      };
    case "LOCAL_AI_DISK_FULL":
      return {
        title: "Not enough free disk space on this Worker",
        detail:
          "Free space on that machine, remove a model you no longer use, or set a different store root for the backend, then try again.",
      };
    case "LOCAL_AI_GATED":
      return {
        title: "This model needs Hugging Face access on the Worker",
        detail:
          "The repository is gated or private. Provide its credential in the Worker machine's own configuration (never in Radium), then resolve again.",
      };
    case "LOCAL_AI_SUDO_REQUIRED":
      return {
        title: "Needs sudo to finish installing",
        detail:
          "Re-run Install… with the machine account's sudo password — it travels sealed to the Worker, is used only for this install's steps, and is never stored. (A wrong password, or an account that may not use sudo, fails here too.) Or follow the exact steps yourself — nothing privileged was installed without it.",
      };
    case "LOCAL_AI_UNSIGNED":
      return {
        title: "The command wasn't trusted",
        detail:
          "The Worker refused this command because its signature did not verify, so nothing ran. Re-queue it from here; if it repeats, the Worker's pairing may need attention.",
      };
    case "LOCAL_AI_FORBIDDEN":
      return {
        title: "The Worker refused this command",
        detail:
          "The signed command was not allowed for this Worker, so nothing ran. Check the Worker is still enrolled for this workspace.",
      };
    case "LOCAL_AI_EXPIRED":
      return {
        title: "This command expired before the Worker claimed it",
        detail:
          "It sat unclaimed too long, so nothing ran. Queue it again — this one is safe to re-send.",
      };
    case "LOCAL_AI_REPLAYED":
      return {
        title: "This command already ran once",
        detail:
          "Commands run exactly once by design, so this delivery was refused as a duplicate. If you still want the action, queue a fresh one.",
      };
    default:
      return {
        title: "Something went wrong on the Worker",
        detail: `Radium received this failure code (${code}) with no more specific reason. Try again, or inspect the engine on that machine.`,
      };
  }
}

/** Plain words for a backend unavailable reason; the raw enum never has to be decoded by the owner. */
export function unavailableReasonLabel(reason: string | undefined): string {
  switch (reason) {
    case "not-installed":
      return "Not installed";
    case "binary-missing":
      return "Binary missing";
    case "docker-unavailable":
      return "Docker unavailable";
    case "docker-permission-denied":
      return "Docker needs sudo access";
    case "service-unreachable":
      return "Service unreachable";
    case "non-loopback-refused":
      return "Refused its non-loopback bind";
    case "engine-error":
      return "Engine error";
    default:
      return "Unavailable";
  }
}

/** How one backend stands for one model, as its chip on the model row reads. */
export type BackendChipKind = "present" | "available" | "missing";

/** One backend chip for a model entry: the backend, how it stands for this model, and the tone. */
export interface BackendChip {
  engine: LocalAiEngine;
  label: string;
  kind: BackendChipKind;
}

/**
 * The per-backend usability line for one model entry, computed from the report alone, showing
 * only backends that can serve this model: presence (this instance, or another instance with
 * the same content digest — never a name match alone) with its state there; otherwise a backend
 * that can serve the model's format, available or missing with its reason in words. A backend
 * whose format list excludes the model's known format — or an unavailable backend of unknown
 * compatibility — gets no chip at all. An unknown model format on an available backend reads
 * as plain availability, never a guessed verdict.
 */
export function backendChipsFor(
  model: LocalAiModelReport,
  engines: readonly LocalAiEngineReport[],
  allModels: readonly LocalAiModelReport[],
): BackendChip[] {
  const chips: BackendChip[] = [];
  for (const engine of engines) {
    const name = engineDisplayName(engine.engine);
    let present: LocalAiModelReport | undefined;
    if (engine.engine === model.engine) {
      present = model;
    } else if (model.digest) {
      present = allModels.find(
        (entry) => entry.engine === engine.engine && entry.digest === model.digest,
      );
    }
    if (present) {
      chips.push({
        engine: engine.engine,
        label: `${name} · ${modelStatus(present.state).label}`,
        kind: "present",
      });
      continue;
    }
    const formats = engine.formats ?? [];
    const canServe =
      model.format !== undefined && formats.length > 0
        ? formats.includes(model.format)
        : engine.available;
    if (!canServe) continue;
    if (!engine.available) {
      chips.push({
        engine: engine.engine,
        label: `${name} · ${unavailableReasonLabel(engine.reason)}`,
        kind: "missing",
      });
    } else {
      chips.push({ engine: engine.engine, label: `${name} · Available`, kind: "available" });
    }
  }
  return chips;
}

/** Whether a backend offers Install…: missing backends, plus Docker-backed image engines. */
export function showInstallFor(engineReport: LocalAiEngineReport): boolean {
  return (
    !engineReport.available ||
    engineReport.engine === "vllm-docker" ||
    engineReport.engine === "custom-image"
  );
}

/**
 * Whether an install can reach a privileged step at all — the only installs that offer the
 * sudo password field. Docker-backed installs may install Docker itself; Docker Model Runner
 * only when Docker is missing. User-space (Ollama binary) and instructions-only (Hipfire
 * binary) installs never run anything privileged, so collecting a password there would be
 * theatre — but either engine in Docker run mode installs exactly like the Docker-backed
 * engines, password field included.
 */
export function installMayNeedSudo(
  engine: LocalAiEngine,
  reason: string | undefined,
  runMode?: "binary" | "docker",
): boolean {
  if ((engine === "ollama" || engine === "hipfire") && runMode === "docker") return true;
  return (
    engine === "vllm-docker" ||
    engine === "custom-image" ||
    (engine === "docker-model-runner" && reason === "docker-unavailable")
  );
}

/**
 * Whether a backend offers Uninstall…: only backends whose install Radium can remove itself
 * (the vLLM runtime image, Ollama's user-space install) — and, for custom-image, only a row
 * naming one declaration (`modelId` given), because that adapter's uninstall targets a single
 * declaration's container and image. Everything else is owner instructions.
 */
export function showUninstallFor(engineReport: LocalAiEngineReport, modelId?: string): boolean {
  if (engineReport.engine === "vllm-docker" || engineReport.engine === "ollama") return true;
  return engineReport.engine === "custom-image" && modelId !== undefined;
}

/** One row of the Backends list, computed from a report alone. */
export interface BackendListEntry {
  engineReport: LocalAiEngineReport;
  /** Row title: the engine name, or a custom declaration's label/id. */
  title: string;
  /** Mono detail line under the title: engine facts, or a custom image reference. */
  detail: string;
  status: LocalAiStatus;
  /** Declaration id this row targets (custom-image rows only). */
  modelId?: string;
  /** The full declaration for Configure… (custom rows reported as models only). */
  declaration?: CustomImageDeclaration;
  /**
   * Whether this row offers Uninstall…: its install exists and Radium can remove it. A
   * not-yet-pulled preset has nothing installed, so it reads false there.
   */
  canUninstall: boolean;
  /** Whether `modelId` names a built-in preset (its uninstall also deletes cached weights). */
  isPreset?: boolean;
  /** Runtime image this row installs/uninstalls, when the row names one. */
  image?: string;
  loadedCount: number;
}

/** The quiet facts line for an engine row: version, store use, unavailable reason in words. */
function engineFactsLine(engineReport: LocalAiEngineReport): string {
  return [
    engineReport.version,
    engineReport.storeBytes !== undefined
      ? `${formatBytes(engineReport.storeBytes)} used`
      : undefined,
    engineReport.available ? undefined : unavailableReasonLabel(engineReport.reason),
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * The Backends list for one Worker report. Every engine is one row — except custom-image,
 * which is not one backend but a family of declarations sharing the Docker mechanics: each
 * reported declaration is its own row (named by label or id, image shown, its model state as
 * the status), and each not-yet-pulled preset gets a "Not pulled" row so it is discoverable
 * and installable before it exists as a model. The generic Custom image row remains only
 * when the Worker reports neither declarations nor presets.
 */
export function backendListEntries(report: LocalAiReport | null | undefined): BackendListEntry[] {
  if (report === undefined || report === null) return [];
  const entries: BackendListEntry[] = [];
  for (const engineReport of report.engines) {
    if (engineReport.engine === "custom-image") {
      entries.push(...customImageEntries(engineReport, report));
      continue;
    }
    const loadedCount = report.models.filter(
      (model) => model.engine === engineReport.engine && model.state === "loaded",
    ).length;
    entries.push({
      engineReport,
      title: engineDisplayName(engineReport.engine),
      detail: engineFactsLine(engineReport),
      status: engineStatus(engineReport.available),
      canUninstall: showUninstallFor(engineReport),
      loadedCount,
    });
  }
  return entries;
}

/** Backends list entries split for display: standard rows flat, customs by availability. */
export interface BackendEntryGroups {
  /** Non-custom engine rows, in report order. */
  standard: BackendListEntry[];
  /** Custom-image entries whose backend the Worker reports available (Docker reachable). */
  customAvailable: BackendListEntry[];
  /** Custom-image entries whose backend the Worker reports unavailable. */
  customUnavailable: BackendListEntry[];
}

/**
 * Partition Backends entries for the pop-up: the five standard engines stay flat rows, while
 * the custom-image family (each declaration or not-yet-pulled preset is its own entry) splits
 * by whether the Worker reports the custom backend available. The dialog renders each custom
 * group under its own accordion, only when the group is non-empty.
 */
export function groupBackendEntries(entries: readonly BackendListEntry[]): BackendEntryGroups {
  const groups: BackendEntryGroups = { standard: [], customAvailable: [], customUnavailable: [] };
  for (const entry of entries) {
    if (entry.engineReport.engine !== "custom-image") {
      groups.standard.push(entry);
    } else if (entry.engineReport.available) {
      groups.customAvailable.push(entry);
    } else {
      groups.customUnavailable.push(entry);
    }
  }
  return groups;
}

/**
 * The custom-image rows for one report: one per reported declaration (model-backed, so
 * uninstallable), one "Not pulled" row per preset the report does not yet carry as a model
 * (nothing installed, so not uninstallable), and the generic Custom image row only when the
 * Worker reports neither.
 */
function customImageEntries(
  engineReport: LocalAiEngineReport,
  report: LocalAiReport,
): BackendListEntry[] {
  const rows: BackendListEntry[] = [];
  const accessNote = engineReport.available
    ? undefined
    : unavailableReasonLabel(engineReport.reason);
  const presetIds = new Set((report.presets ?? []).map((preset) => preset.id));
  const seen = new Set<string>();
  for (const model of report.models) {
    if (model.engine !== "custom-image") continue;
    const declaration = model.declaration;
    if (declaration === undefined) continue;
    seen.add(declaration.id);
    rows.push({
      engineReport,
      title: declaration.label ?? model.name ?? declaration.id,
      detail: [declaration.image, accessNote].filter(Boolean).join(" · "),
      status: engineReport.available ? modelStatus(model.state) : engineStatus(false),
      modelId: declaration.id,
      declaration,
      canUninstall: true,
      isPreset: presetIds.has(declaration.id),
      image: declaration.image,
      loadedCount: model.state === "loaded" ? 1 : 0,
    });
  }
  for (const preset of report.presets ?? []) {
    if (seen.has(preset.id)) continue;
    rows.push({
      engineReport,
      title: preset.label ?? preset.id,
      detail: [preset.image, accessNote].filter(Boolean).join(" · "),
      status: engineReport.available ? { state: "idle", label: "Not pulled" } : engineStatus(false),
      modelId: preset.id,
      canUninstall: false,
      isPreset: true,
      image: preset.image,
      loadedCount: 0,
    });
  }
  if (rows.length === 0) {
    rows.push({
      engineReport,
      title: engineDisplayName(engineReport.engine),
      detail: engineFactsLine(engineReport),
      status: engineStatus(engineReport.available),
      canUninstall: showUninstallFor(engineReport),
      loadedCount: report.models.filter(
        (model) => model.engine === "custom-image" && model.state === "loaded",
      ).length,
    });
  }
  return rows;
}

/** How a loaded model spreads over the owner's selected GPUs. */
export type GpuDistributionMethod = "single" | "tensor" | "pipeline";

/** The GPU selection a load dialog makes: a method plus the devices (or a manual count) it spans. */
export interface LoadDistribution {
  method: GpuDistributionMethod;
  /** Reported device indexes selected; empty when devices are unknown and `manualCount` carries the choice. */
  gpuIndexes: readonly number[];
  /** GPU count chosen by hand when the Worker reports no per-device figures. */
  manualCount?: number;
}

/** One load-fit verdict against the selected GPUs, in words plus the figures behind them. */
export interface LoadFit {
  headline: string;
  verdict: "fits" | "spill" | "shortfall" | "unknown";
  /** The estimate basis (max band, else the weights-only lower bound); absent when unsized. */
  basisBytes?: number;
  /** Summed VRAM over the selected devices (or the reported aggregate); absent when unknown. */
  selectedVramBytes?: number;
  /** Estimated per-GPU share under tensor parallelism; absent for other methods. */
  perGpuBytes?: number;
  /** GPUs the fit spans. */
  gpuCount: number;
}

/**
 * Fit of one footprint estimate against a GPU selection: combined selected VRAM first, then the
 * free-RAM spill, then the shortfall — each named in words. Tensor parallelism divides the
 * estimate evenly (labelled an estimate, since vLLM shards weights and KV across ranks);
 * pipeline parallelism is reported total-only because its layer split is uneven.
 */
export function loadFit(input: {
  estimate: FootprintEstimate;
  hardware: LocalAiHardwareFigures | undefined;
  distribution: LoadDistribution;
}): LoadFit {
  const { estimate, hardware, distribution } = input;
  const basis = estimate.maxBytes ?? estimate.minBytes;
  const { selectedVramBytes, gpuCount } = selectedGpuFigures(hardware, distribution);
  const perGpuBytes =
    distribution.method === "tensor" && gpuCount > 1 && basis !== undefined
      ? Math.ceil(basis / gpuCount)
      : undefined;
  const result: LoadFit = {
    headline: "",
    verdict: "unknown",
    ...(basis !== undefined ? { basisBytes: basis } : {}),
    ...(selectedVramBytes !== undefined ? { selectedVramBytes } : {}),
    ...(perGpuBytes !== undefined ? { perGpuBytes } : {}),
    gpuCount,
  };
  if (basis === undefined) {
    result.headline = "Footprint unknown for this model at this context";
    return result;
  }
  const size =
    estimate.known && estimate.maxBytes !== null
      ? `~${formatBytes(estimate.maxBytes)}`
      : `at least ${formatBytes(estimate.minBytes ?? basis)}`;
  const span =
    gpuCount > 1
      ? ` across ${gpuCount} GPUs (${distribution.method === "tensor" ? "tensor parallel" : "pipeline parallel"})`
      : "";
  if (selectedVramBytes === undefined) {
    result.headline = `${size} estimated footprint${span} — this Worker's GPU VRAM is unknown`;
    return result;
  }
  if (basis <= selectedVramBytes) {
    result.verdict = "fits";
    result.headline = `${size}${span} — fits the selected ${formatBytes(selectedVramBytes)} VRAM`;
    return result;
  }
  const over = basis - selectedVramBytes;
  const freeRamBytes = hardware?.freeRamBytes;
  if (freeRamBytes !== undefined && basis <= selectedVramBytes + freeRamBytes) {
    result.verdict = "spill";
    result.headline = `${size}${span} — ~${formatBytes(over)} would spill from the selected VRAM to system RAM`;
    return result;
  }
  result.verdict = "shortfall";
  result.headline =
    freeRamBytes !== undefined
      ? `${size}${span} — exceeds the selected VRAM + free RAM by ~${formatBytes(over - freeRamBytes)}`
      : `${size}${span} — exceeds the selected ${formatBytes(selectedVramBytes)} VRAM`;
  return result;
}

/**
 * The VRAM a GPU selection spans and how many GPUs it spans: the summed totals of the selected
 * reported devices, falling back to the aggregate VRAM (count from the manual choice) when the
 * host enumerated none. Unknown stays unknown — never a summed guess.
 */
function selectedGpuFigures(
  hardware: LocalAiHardwareFigures | undefined,
  distribution: LoadDistribution,
): { selectedVramBytes?: number; gpuCount: number } {
  const knownDevices = (hardware?.devices ?? []).filter(
    (device) => device.vramTotalBytes !== undefined,
  );
  const selected =
    distribution.gpuIndexes.length > 0
      ? knownDevices.filter((device) => distribution.gpuIndexes.includes(device.index))
      : [];
  return {
    selectedVramBytes:
      selected.length > 0
        ? selected.reduce((sum, device) => sum + (device.vramTotalBytes ?? 0), 0)
        : hardware?.vramBytes,
    gpuCount:
      distribution.gpuIndexes.length > 0
        ? distribution.gpuIndexes.length
        : (distribution.manualCount ?? 1),
  };
}

/**
 * One preflight evidence string in plain words, or `null` when the verdict already states that
 * fact as its own line (storage, spill, disk) and restating it would only add machine-shaped
 * noise. Unknown shapes pass through with their colons opened up.
 */
export function evidenceLabel(line: string): string | null {
  if (line.startsWith("format:")) {
    const format = line.slice("format:".length);
    return format === "unknown" ? "Format unknown" : `Format ${format}`;
  }
  if (line === "weights-only-lower-bound") return "Weights only — KV cache size unknown";
  if (line === "footprint-estimate-with-overhead") return "Estimate includes runtime overhead";
  if (line === "footprint:unknown") return "Footprint unknown";
  if (line === "unknown-hardware") return "Machine memory unknown";
  if (line === "no-engine-serves-format") return "No backend serves this format";
  if (line === "insufficient-disk-for-storage") return null;
  if (line.startsWith("storage-bytes:") || line === "storage:unknown") return null;
  if (line.startsWith("spill-to-ram-bytes:")) return null;
  if (line.startsWith("kv-cache-bytes:")) return null;
  if (line.startsWith("kv-cache-dtype:"))
    return `KV cache dtype ${line.slice("kv-cache-dtype:".length)}`;
  if (line.startsWith("serving-engine:")) {
    const [, engine, availability] = line.split(":");
    const name = engineDisplayName(engine as LocalAiEngine);
    return availability === "available"
      ? `${name} available`
      : `${name}: ${unavailableReasonLabel(availability)}`;
  }
  if (line.startsWith("local-import:")) return null;
  if (line === "import-cross-filesystem-copy")
    return "Import copies the weights (different filesystem)";
  if (line === "context-beyond-trained-experimental")
    return "Beyond the trained maximum (experimental)";
  if (line === "beyond-trained-context-requires-experimental") {
    return "Beyond the trained maximum needs the experimental acknowledgement";
  }
  return line;
}

/**
 * Exact owner instructions for an engine that is not ready, shown beside its Install button.
 * `null` when the engine is available or install can simply proceed. When a sudo credential is
 * stored on the Worker yet Docker access is still refused, the stored password is named as the
 * likely thing that stopped working, with its fix living in Settings → Workers.
 */
export function installHintFor(
  engine: LocalAiEngine,
  available: boolean,
  reason: string | undefined,
  sudoCredentialStored = false,
): string | null {
  if (available) {
    return engine === "vllm-docker" || engine === "custom-image"
      ? "Install pulls the runtime image(s) this engine starts from."
      : null;
  }
  switch (engine) {
    case "docker-model-runner":
      return "Start Docker, then enable Model Runner host access (Docker Desktop: Settings → General → Enable host access to the Model Runner; Docker Engine: start the model-runner service), then try Install again.";
    case "hipfire":
      return "Install Hipfire on this machine — its installer downloads the AMD GPU kernels for your card — then try Install again. Or set Run mode to Docker in Configure… to run the published Hipfire image instead.";
    case "vllm-docker":
    case "custom-image":
      if (reason === "docker-permission-denied") {
        return sudoCredentialStored
          ? "Docker is installed, but this Worker's account cannot access it without sudo — and the sudo password stored on this Worker did not unlock it, so it may be wrong or expired. Update it in Settings → Workers, or add the account to the docker group (sudo usermod -aG docker <account>) and restart the Worker in a fresh login session."
          : "Docker is installed, but this Worker's account cannot access it without sudo. Add the account to the docker group (sudo usermod -aG docker <account>), then restart the Worker in a fresh login session so it runs with the new group — or Install with the sudo password and Radium adds it for you.";
      }
      return reason === "docker-unavailable"
        ? "Install Docker on this machine, then Install again — Radium pulls the engine image for you."
        : "Install pulls the runtime image this engine starts from.";
    case "ollama":
      return "Install fetches the user-space Ollama binary into this Worker's state directory — no sudo needed. Or set Run mode to Docker in Configure… to run the official Ollama image instead.";
    default:
      return null;
  }
}

/** Configuration fields a model's engine actually applies; anything else is not offered as working. */
export interface LocalAiConfigFields {
  /** Load-time context knob exists (vLLM `--max-model-len`, Ollama `num_ctx`). */
  context: boolean;
  kvCacheDtype: boolean;
  device: boolean;
  image: boolean;
  gpuFlags: boolean;
  extraArgs: boolean;
  maxNumSeqs: boolean;
  keepAlive: boolean;
  /** Binary-or-Docker run-mode choice exists (Ollama, Hipfire; Docker is their only other mode). */
  runMode: boolean;
}

/** The inline-config field set per engine (mirrors what each adapter consumes at load/start). */
export const configFieldsFor: Record<LocalAiEngine, LocalAiConfigFields> = {
  "docker-model-runner": {
    context: false,
    kvCacheDtype: false,
    device: false,
    image: false,
    gpuFlags: false,
    extraArgs: false,
    maxNumSeqs: false,
    keepAlive: false,
    runMode: false,
  },
  "vllm-docker": {
    context: true,
    kvCacheDtype: true,
    device: true,
    image: true,
    gpuFlags: true,
    extraArgs: true,
    maxNumSeqs: true,
    keepAlive: false,
    runMode: false,
  },
  ollama: {
    context: true,
    kvCacheDtype: false,
    device: false,
    image: true,
    gpuFlags: false,
    extraArgs: false,
    maxNumSeqs: false,
    keepAlive: true,
    runMode: true,
  },
  hipfire: {
    context: false,
    kvCacheDtype: false,
    device: false,
    image: true,
    gpuFlags: false,
    extraArgs: false,
    maxNumSeqs: false,
    keepAlive: false,
    runMode: true,
  },
  "custom-image": {
    context: true,
    kvCacheDtype: false,
    device: false,
    image: false,
    gpuFlags: false,
    extraArgs: false,
    maxNumSeqs: false,
    keepAlive: false,
    runMode: false,
  },
};
