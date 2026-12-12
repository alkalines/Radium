import { RADIUM_LOCAL_AI_SLUG } from "contracts/gateway/provider";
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
  type LocalAiTuningProfile,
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
 * insufficiencies do, until the owner confirms. `unsupported_format` is deliberately absent:
 * no confirmation makes a backend serve a format outside its matrix, so the pull pop-up blocks
 * that pairing outright instead (see {@link pullFormatBlock}).
 */
export function preflightNeedsPullAnyway(preflight: LocalAiPreflight): boolean {
  return (
    preflight.sufficiency === "insufficient_memory" ||
    preflight.sufficiency === "insufficient_disk" ||
    preflight.sufficiency === "engine_missing"
  );
}

/** How a reported backend stands for one model format: serving it, provably not, or unknown. */
export type BackendFormatSupport = "serves" | "cannot-serve" | "unknown";

/**
 * Whether one reported backend can serve a format, from the format list its report carries.
 * Unknown format, an unreported format list, and an empty list all read `unknown` — only a
 * reported non-empty list missing the format proves `cannot-serve`, so older Workers that
 * report no formats never block a pull here (the Worker's own pull-time refusal still applies).
 */
export function backendFormatSupport(
  engineReport: LocalAiEngineReport,
  format: string | undefined,
): BackendFormatSupport {
  if (format === undefined || format === "") return "unknown";
  const formats = engineReport.formats;
  if (formats === undefined || formats.length === 0) return "unknown";
  return formats.includes(format) ? "serves" : "cannot-serve";
}

/** Display names of the reported backends that can serve a format, in report order. */
export function servingBackendNames(
  format: string | undefined,
  engines: readonly LocalAiEngineReport[],
): string[] {
  if (format === undefined || format === "") return [];
  return engines
    .filter((entry) => backendFormatSupport(entry, format) === "serves")
    .map((entry) => engineDisplayName(entry.engine));
}

/**
 * The support line a pull variant row carries: the backends serving its format, or — only when
 * every reported backend's format list is known and none serves it — that no backend here
 * serves it. `null` whenever the format or the lists are unknown, so nothing is claimed.
 */
export function variantSupportText(
  format: string | undefined,
  engines: readonly LocalAiEngineReport[],
): string | null {
  if (format === undefined || format === "") return null;
  const serving = servingBackendNames(format, engines);
  if (serving.length > 0) return `Serves on ${serving.join(", ")}`;
  const everyListKnown =
    engines.length > 0 && engines.every((entry) => (entry.formats?.length ?? 0) > 0);
  return everyListKnown ? `No backend here serves ${format}` : null;
}

/** The backend-choice suffix naming format support (` — serves gguf`), or `""` when unknown. */
export function backendChoiceSuffix(
  engineReport: LocalAiEngineReport,
  format: string | undefined,
): string {
  if (format === undefined || format === "") return "";
  const support = backendFormatSupport(engineReport, format);
  if (support === "serves") return ` — serves ${format}`;
  if (support === "cannot-serve") return ` — can't serve ${format}`;
  return "";
}

/**
 * The pull pop-up's default backend: an available backend that serves the known format first
 * (Docker Model Runner preferred among those, as before), else the previous fallback —
 * Docker Model Runner when available, then any available backend, else `null`.
 */
export function defaultPullEngine(
  engines: readonly LocalAiEngineReport[],
  format: string | undefined,
): LocalAiEngine | null {
  const available = engines.filter((entry) => entry.available);
  if (format !== undefined && format !== "") {
    const serving = available.filter((entry) => backendFormatSupport(entry, format) === "serves");
    const preferred = serving.find((entry) => entry.engine === "docker-model-runner") ?? serving[0];
    if (preferred !== undefined) return preferred.engine;
  }
  const fallback =
    available.find((entry) => entry.engine === "docker-model-runner") ?? available[0];
  return fallback?.engine ?? null;
}

/**
 * Why the chosen backend cannot pull the chosen variant, or `null` when nothing proves it
 * cannot. The preview Worker's reported format lists decide first; each selected Worker's
 * preflight verdict cross-checks after (a non-empty serving list excluding the chosen backend,
 * or an `unsupported_format` verdict for a known format). Unknown formats and unreported
 * lists never block. Hipfire's wording names its registry-only path: it serves its own
 * converted MQ/HFQ bytes and never converts GGUF or safetensors weights.
 */
export function pullFormatBlock(input: {
  engine: LocalAiEngine | null;
  format: string | undefined;
  engines: readonly LocalAiEngineReport[];
  verdicts: readonly { workerName: string; preflight: LocalAiPreflight }[];
}): string | null {
  const { engine, format, engines, verdicts } = input;
  if (engine !== null && format !== undefined && format !== "") {
    const report = engines.find((entry) => entry.engine === engine);
    if (report !== undefined && backendFormatSupport(report, format) === "cannot-serve") {
      const serving = servingBackendNames(format, engines).join(", ");
      const instead = serving === "" ? "" : ` Pull this with ${serving} instead.`;
      const name = engineDisplayName(engine);
      if (engine === "hipfire") {
        return `${name} can't serve ${format} models — it pulls only its own registry models (MQ/HFQ builds) and never converts GGUF or safetensors weights.${instead}`;
      }
      return `${name} can't serve ${format} models.${instead}`;
    }
  }
  for (const { workerName, preflight } of verdicts) {
    if (
      engine !== null &&
      preflight.servingEngines.length > 0 &&
      !preflight.servingEngines.some((entry) => entry.engine === engine)
    ) {
      const serving = preflight.servingEngines
        .map((entry) => engineDisplayName(entry.engine))
        .join(", ");
      return `${engineDisplayName(engine)} is not a serving backend for this format on ${workerName} — its verdict names ${serving}.`;
    }
    if (format !== undefined && format !== "" && preflight.sufficiency === "unsupported_format") {
      return `No backend on ${workerName} serves ${format} models.`;
    }
  }
  return null;
}

/**
 * Whether a catalogue entry matches a search query: every whitespace-separated query term must
 * appear (case-insensitively) in at least one of the entry's texts — its tag, file name, quant,
 * label, or description. An empty query matches everything, so the catalogue starts unfiltered.
 */
export function catalogueMatchesQuery(
  query: string,
  texts: readonly (string | undefined)[],
): boolean {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;
  const haystacks = texts
    .filter((text) => text !== undefined && text !== "")
    .map((text) => text.toLowerCase());
  return terms.every((term) => haystacks.some((haystack) => haystack.includes(term)));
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

/** Display name every local registration is offered under: the one Radium Local AI provider. */
export const LOCAL_AI_PROVIDER_NAME = "Radium Local AI";

/** Catalogue-provider identity the local provider snapshot carries, so the picker shows one logo. */
export const LOCAL_AI_CATALOGUE_PROVIDER = "radium-local-ai";

/**
 * Slug of the workspace's single physical Radium Local AI provider. Every engine offer on
 * every Worker registers into this one provider; each offer records its own engine endpoint
 * and the server's custom local-AI provider dispatches to it.
 */
export const LOCAL_AI_PROVIDER_SLUG = RADIUM_LOCAL_AI_SLUG;

/**
 * Global author for a registered local model: the upstream id's owner segment (`owner/repo`)
 * when it has one, else the Radium Local AI identity itself.
 */
export function authorForUpstream(upstreamId: string): { name: string; slug: string } {
  const owner = upstreamId.split("/")[0]?.trim() ?? "";
  if (owner && upstreamId.includes("/")) {
    return { name: owner, slug: slugifyModelId(owner) };
  }
  return { name: LOCAL_AI_PROVIDER_NAME, slug: LOCAL_AI_CATALOGUE_PROVIDER };
}

/**
 * Catalogue slug a registration derives from the owner's registered model ID (autogenerated
 * from the upstream id, editable for a `:flavor` or a custom ID): the same slugification as
 * every other local offer, so the same ID re-registers to the same catalogue model.
 */
export function registrationSlugFor(registeredId: string): string {
  return slugifyModelId(registeredId);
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
  /** Weights term the band sizes from, when the model reports a size. */
  weightsBytes?: number;
  /** Context the KV term was sized at; absent in the weights-only band. */
  contextLength?: number;
}

/**
 * The KV cache dtype values the load dialog offers: a curated portable subset of current
 * vLLM's `cache_dtype` enum (its full list also carries single-vendor and bleeding-edge
 * spellings that vary by build; anything else stays available as an extra launch argument).
 */
export const KV_CACHE_DTYPE_VALUES = [
  "float16",
  "bfloat16",
  "fp8",
  "fp8_e4m3",
  "fp8_e5m2",
] as const;

/**
 * The vLLM reasoning parser names the load dialog offers, for the reasoning-model families
 * current builds ship parsers for. The saved profile field itself is a free name token (a
 * build may carry parsers this list omits, reachable as a saved value or extra argument);
 * "none" is the engine default, which passes no flag and leaves thinking inline.
 */
export const REASONING_PARSERS = [
  "deepseek_r1",
  "deepseek_v3",
  "qwen3",
  "granite",
  "hunyuan_a13b",
  "glm45",
] as const;

/**
 * The vLLM tool-call parser names the load dialog suggests: the common families current
 * builds ship parsers for. Like the reasoning names this is a suggestion list over a free
 * name token, never a gate — a name the installed build lacks fails that launch with the
 * engine's own list of valid names in the excerpt (see `invalidParserHint`).
 */
export const TOOL_CALL_PARSERS = [
  "hermes",
  "llama3_json",
  "mistral",
  "deepseek_v3",
  "deepseek_v31",
  "qwen3_xml",
  "glm45",
  "glm47",
  "granite",
  "xlam",
  "pythonic",
] as const;

/**
 * A saved KV cache dtype in the form the dialog offers and vLLM accepts, or `""` for the
 * engine default. Legacy spellings saved by earlier builds migrate visibly on open:
 * `fp16`/`bf16` are respellings of `float16`/`bfloat16`, and the GGUF quant names `q8_0`/`q4_0`
 * (never valid for vLLM) become `fp8`, the nearest valid quantized KV. Anything unrecognized
 * becomes the engine default rather than a value the dropdown cannot show.
 */
export function normalizeKvCacheDtype(value: string | undefined): string {
  const normalized = value?.trim().toLowerCase();
  if (normalized === undefined || normalized === "" || normalized === "auto") return "";
  if (normalized === "fp16") return "float16";
  if (normalized === "bf16") return "bfloat16";
  if (normalized === "q8_0" || normalized === "q4_0") return "fp8";
  return (KV_CACHE_DTYPE_VALUES as readonly string[]).includes(normalized) ? normalized : "";
}

/**
 * The KV cache precision values the load dialog offers on Hipfire (`serve --kv-mode`):
 * its whole-cache presets across builds — 8-bit Q8, native fp8/bf16, and the packed-bit
 * FWHT rotations. Anything else Hipfire reports or refuses stays out of the choice.
 */
export const HIPFIRE_KV_CACHE_DTYPE_VALUES = [
  "q8",
  "fp8",
  "bf16",
  "fwht4",
  "fwht3",
  "fwht2",
] as const;

/** The KV precision values a model's engine accepts in the load dialog. */
export function kvCacheDtypeValuesFor(engine: LocalAiEngine): readonly string[] {
  return engine === "hipfire" ? HIPFIRE_KV_CACHE_DTYPE_VALUES : KV_CACHE_DTYPE_VALUES;
}

/**
 * A saved KV precision in the form this engine's dialog offers, or `""` for the engine
 * default. Hipfire spellings migrate to the values current builds accept: `fp16` is
 * `bf16`, `q8_0`/`int8` are `q8`, and the deprecated `asymN`/`turboN` rotations (bare
 * `turbo` = `fwht3`) are their `fwhtN` successors; every other engine keeps the vLLM
 * normalization above.
 */
export function normalizeKvCacheDtypeFor(engine: LocalAiEngine, value: string | undefined): string {
  if (engine !== "hipfire") return normalizeKvCacheDtype(value);
  const normalized = value?.trim().toLowerCase();
  if (normalized === undefined || normalized === "" || normalized === "auto") return "";
  if (normalized === "fp16") return "bf16";
  if (normalized === "q8_0" || normalized === "int8") return "q8";
  if (normalized === "turbo") return "fwht3";
  const legacy = /^(?:asym|turbo)([234])$/.exec(normalized);
  if (legacy !== null) return `fwht${legacy[1]}`;
  return (HIPFIRE_KV_CACHE_DTYPE_VALUES as readonly string[]).includes(normalized)
    ? normalized
    : "";
}

/**
 * Bytes per KV element by single-axis layout name; mirrors the Worker's mapping.
 * Hipfire's packed-bit axes (`fwhtN` and the `asymN`/`turboN`/`lloydN` spellings) store
 * N packed bits per element. Q8_0 stores a group of 32 elements in 34 bytes (data plus
 * scale).
 */
const KV_AXIS_BYTES_PER_ELEMENT: Record<string, number> = {
  fp8: 1,
  fp8_e4m3: 1,
  fp8_e5m2: 1,
  q8: 34 / 32,
  q8_0: 34 / 32,
  int8: 34 / 32,
  fwht4: 4 / 8,
  asym4: 4 / 8,
  turbo4: 4 / 8,
  lloyd4: 4 / 8,
  fwht3: 3 / 8,
  asym3: 3 / 8,
  turbo3: 3 / 8,
  turbo: 3 / 8,
  lloyd3: 3 / 8,
  fwht2: 2 / 8,
  asym2: 2 / 8,
  turbo2: 2 / 8,
  lloyd2: 2 / 8,
  bf16: 2,
  float16: 2,
  f16: 2,
  f32: 4,
  float32: 4,
};

/** Bytes per element for one KV axis layout; unrecognized names take the conservative 2. */
function kvAxisBytesPerElement(name: string): number {
  return KV_AXIS_BYTES_PER_ELEMENT[name] ?? 2;
}

/**
 * Bytes per KV element for a reported or saved cache dtype; mirrors the Worker. A split
 * layout (`k+v`, a daemon-reported `K=… V=…` pair) averages its two axes, and a bare
 * packed-bit preset seeds a split pair (packed K beside Q8 V), averaging against Q8 —
 * sizing the whole cache at the K axis alone understates what the daemon allocates.
 */
function kvDtypeMultiplier(kvCacheDtype: string | undefined): number {
  const name = kvCacheDtype?.trim().toLowerCase();
  if (name === undefined || name === "") return 2;
  const plus = name.indexOf("+");
  if (plus > 0) {
    return (
      (kvAxisBytesPerElement(name.slice(0, plus).trim()) +
        kvAxisBytesPerElement(name.slice(plus + 1).trim())) /
      2
    );
  }
  if (/^(fwht[234]|asym[234]|turbo[234]?)$/.test(name)) {
    return (kvAxisBytesPerElement(name) + kvAxisBytesPerElement("q8")) / 2;
  }
  return kvAxisBytesPerElement(name);
}

/**
 * Estimate a model's memory footprint at a context length from its reported facts (weights size
 * and KV evidence): the same band the Worker's preflight computes before a pull, recomputed
 * here live as the inline configuration's context changes. Unknown weights stay unknown and a
 * missing KV term stays a weights-only lower bound — never a precise-looking number.
 */
export function estimateFootprint(input: {
  weightsBytes?: number;
  /**
   * Engine-measured non-KV footprint (weights plus runtime) from the model's last start on
   * this Worker, when reported. It replaces the weights term outright and drops the overhead
   * multiplier (the measurement already includes the loader's real allocations; only the
   * fixed margin remains for what varies between boots).
   */
  measuredFootprintBytes?: number;
  kv?: EstimateKvEvidence;
  contextLength?: number;
  kvCacheDtype?: string;
}): FootprintEstimate {
  const weightsTerm = input.measuredFootprintBytes ?? input.weightsBytes;
  if (weightsTerm === undefined) return { maxBytes: null, known: false };
  if (input.kv === undefined || input.contextLength === undefined || !(input.contextLength > 0)) {
    return {
      minBytes: weightsTerm,
      maxBytes: null,
      known: false,
      weightsBytes: input.weightsBytes,
    };
  }
  const kvBytes = Math.ceil(
    input.contextLength *
      input.kv.layers *
      input.kv.kvHeads *
      input.kv.headDim *
      2 *
      kvDtypeMultiplier(input.kvCacheDtype),
  );
  const minBytes = weightsTerm + kvBytes;
  return {
    minBytes,
    maxBytes:
      input.measuredFootprintBytes !== undefined
        ? minBytes + ESTIMATE_FIXED_OVERHEAD_BYTES
        : Math.ceil(minBytes * ESTIMATE_OVERHEAD_MULTIPLIER) + ESTIMATE_FIXED_OVERHEAD_BYTES,
    known: true,
    kvBytes,
    weightsBytes: input.weightsBytes,
    contextLength: input.contextLength,
  };
}

/**
 * The context a footprint estimate sizes its KV term at, in precedence order: the owner's chosen
 * context, then the context the engine currently serves, then the trained maximum. Engines with
 * no context knob (Docker Model Runner) never produce a chosen value, so their estimate
 * sizes at the served context — or the trained maximum, labelled as such by the breakdown line —
 * instead of collapsing to a weights-only lower bound whenever KV evidence exists. `undefined`
 * when no positive context is known at all.
 */
export function sizingContextFor(input: {
  chosenContextLength?: number;
  servedContextLength?: number;
  trainedMaxContext?: number;
}): number | undefined {
  for (const candidate of [
    input.chosenContextLength,
    input.servedContextLength,
    input.trainedMaxContext,
  ]) {
    if (candidate !== undefined && candidate > 0) return candidate;
  }
  return undefined;
}

/**
 * Hipfire's schema-default served context (`memory.max_seq`'s built-in default): what a
 * tag with no Hipfire-lowered default loads at. The Qwen3.5/3.6/3.8, DeepSeek-V4-Flash,
 * and Muse Glimmer tag families carry higher lowered defaults (see
 * {@link hipfireTagDefaultContextLength}); sizing a blanket 32,768 for those understates
 * the KV cache Hipfire actually allocates roughly eightfold.
 */
export const HIPFIRE_DEFAULT_CONTEXT_LENGTH = 32768;

/** Hipfire's highest accepted served context (`memory.max_seq` bounds, 512–1,048,576). */
export const HIPFIRE_MAX_CONTEXT_LENGTH = 1048576;

/** Hipfire's default KV mode upstream (`auto` resolves to 8-bit Q8 KV on most GPUs). */
export const HIPFIRE_DEFAULT_KV_CACHE_DTYPE = "q8";

/** Hipfire's unconfigured idle-unload timeout, for naming the default on its model rows. */
export const HIPFIRE_DEFAULT_IDLE_TIMEOUT_SECONDS = 300;

/**
 * The default served context Hipfire itself lowers for a registry tag family (its
 * tag-policy layer, which explicit owner config still overrides): Qwen3.5/3.6/3.8 serve
 * at 262,144, DeepSeek-V4-Flash at 1,048,576, Muse Glimmer at 131,072, and every other
 * tag at the 32,768 schema default. Draft/DFlash sidecars carry no lowered default.
 * Accepts registry tags (`qwen3.5:9b`) and store file names alike (`qwen3.5-9b.mq4`).
 */
export function hipfireTagDefaultContextLength(modelId: string | undefined): number {
  if (modelId === undefined) return HIPFIRE_DEFAULT_CONTEXT_LENGTH;
  const name = (modelId.split("/").at(-1) ?? modelId).toLowerCase();
  if (name.includes("draft") || name.includes("dflash")) return HIPFIRE_DEFAULT_CONTEXT_LENGTH;
  if (name.startsWith("qwen3.5") || name.startsWith("qwen3.6") || name.startsWith("qwen3.8")) {
    return 262144;
  }
  if (name.startsWith("deepseek-v4-flash") || name.startsWith("deepseek4")) return 1048576;
  if (name.startsWith("muse-glimmer")) return 131072;
  return HIPFIRE_DEFAULT_CONTEXT_LENGTH;
}

/**
 * The trained-maximum candidate a sizing context falls back to, per engine: Hipfire sizes
 * at its own tag-family default served context (capped by a smaller trained maximum)
 * instead of the trained window; every other engine keeps the trained maximum as before.
 * Without a model id the tag family is unknown and the schema default applies.
 */
export function sizingTrainedContextFor(
  engine: LocalAiEngine,
  trainedMaxContext: number | undefined,
  modelId?: string,
): number | undefined {
  if (engine !== "hipfire") return trainedMaxContext;
  const tagDefault = hipfireTagDefaultContextLength(modelId);
  return trainedMaxContext === undefined ? tagDefault : Math.min(trainedMaxContext, tagDefault);
}

/**
 * The KV cache dtype an estimate sizes at, in precedence order: the saved profile's choice,
 * then the dtype the engine itself reported for the model, then Hipfire's default 8-bit KV
 * (its `auto` resolution on most GPUs). `undefined` keeps the conservative two-byte sizing.
 */
export function effectiveKvCacheDtype(
  engine: LocalAiEngine,
  savedDtype: string | undefined,
  reportedDtype: string | undefined,
): string | undefined {
  const saved = savedDtype?.trim();
  if (saved) return saved;
  const reported = reportedDtype?.trim();
  if (reported) return reported;
  return engine === "hipfire" ? HIPFIRE_DEFAULT_KV_CACHE_DTYPE : undefined;
}

/** An idle span in plain words: `45s`, `5 min`, `2 hr`. */
export function formatIdleSpan(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds % 3600 === 0) return `${seconds / 3600} hr`;
  if (seconds % 60 === 0) return `${seconds / 60} min`;
  return `${seconds}s`;
}

/**
 * The cue naming Hipfire's own idle unload on a Hipfire model's row: shown while it is
 * loaded, and while the (available) daemon no longer holds it resident — the state its
 * self-unload leaves behind, which otherwise reads as an unexplained flip to Unloaded.
 * `null` for other engines and states, and never for a Radium-side residency action.
 */
export function hipfireIdleCue(input: {
  engine: LocalAiEngine;
  state: LocalAiModelReport["state"];
  engineAvailable: boolean | undefined;
  idleTimeoutSeconds: number | undefined;
}): string | null {
  if (input.engine !== "hipfire") return null;
  const daemonUpUnloaded = input.state === "unloaded" && input.engineAvailable === true;
  if (input.state !== "loaded" && !daemonUpUnloaded) return null;
  if (input.idleTimeoutSeconds === 0) {
    return "Hipfire idle unload is off (saved setting) — this model stays resident until it is unloaded or Hipfire stops.";
  }
  const span =
    input.idleTimeoutSeconds === undefined
      ? `after ${formatIdleSpan(HIPFIRE_DEFAULT_IDLE_TIMEOUT_SECONDS)} idle by default`
      : `after ${formatIdleSpan(input.idleTimeoutSeconds)} idle (saved setting)`;
  return `Hipfire unloads idle models itself, ${span}; its daemon stays up and the next request reloads the model.`;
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
          "No automated path exists for this step on this backend — the model, its format, or this Worker's GPU hardware may not be supported here. The backend's Install… or Default loads… pop-up names any manual step instead.",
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
 * Chip label for a backend holding these weights: the instance's lifecycle word, except an
 * unknown state reads as plain **Present** — the chip asserts presence, and presenting
 * "unknown" as the backend's state would name a backend after our ignorance of its residency.
 */
function presentChipLabel(engine: LocalAiEngine, state: LocalAiModelReport["state"]): string {
  const name = engineDisplayName(engine);
  return state === "unknown" ? `${name} · Present` : `${name} · ${modelStatus(state).label}`;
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
        label: presentChipLabel(engine.engine, present.state),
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

/**
 * Normalized upstream identity (hub prefixes stripped, slugified) for presentation grouping:
 * `hf.co/org/repo` and `org/repo` slug alike, while quant tags stay distinct tokens.
 */
function upstreamModelSlug(model: LocalAiModelReport): string {
  const upstream = model.endpoint?.upstreamModelId ?? model.modelId;
  const stripped = upstream.replace(/^(?:https?:\/\/)?(?:www\.)?(?:hf\.co|huggingface\.co)\//i, "");
  // A container-derived instance after a Worker restart is addressed by its container slug
  // (`hf-co-org-repo`), where the hub host survives as slug tokens; strip those too.
  return slugifyModelId(stripped)
    .replace(/^www-/, "")
    .replace(/^hf-co-/, "")
    .replace(/^huggingface-co-/, "");
}

/**
 * Repository segment of the upstream identity (hub prefixes stripped, slugified): the last
 * path segment, so DMR's `ai/<repo>` catalog tag and the hub's `<org>/<repo>` share one
 * segment. A slash-less container slug keeps its org tokens, which the suffix comparison in
 * `modelsRepresentSameWeights` absorbs.
 */
function repoSegmentSlug(model: LocalAiModelReport): string {
  const upstream = model.endpoint?.upstreamModelId ?? model.modelId;
  const stripped = upstream.replace(/^(?:https?:\/\/)?(?:www\.)?(?:hf\.co|huggingface\.co)\//i, "");
  return slugifyModelId(stripped.split("/").at(-1) ?? stripped);
}

/**
 * Whether two reported sizes are the same size for presentation grouping. Exact equality is
 * too strict across engines: DMR reports a human-rounded size (`5.5 GiB`) while a bind-mounted
 * import reports exact hub bytes, and counted file sets differ by a few config/tokenizer files.
 * A small relative tolerance (2%, floor 2 MiB) absorbs both without admitting a different quant
 * (which the slug already distinguishes) or a genuinely different revision.
 */
function sizesApproximatelyEqual(a: number, b: number): boolean {
  const diff = Math.abs(a - b);
  return diff <= Math.max(2 * 1024 * 1024, Math.max(a, b) * 0.02);
}

/**
 * Whether two reported instances represent the same weights for presentation grouping (one
 * entry, several runners). Equal engine-exposed digests prove it outright, as does serving
 * from the very same directory (a bind-mounted import reports its source bundle as its
 * `storePath`). Differing digests do not disprove it (DMR reports a manifest digest, a
 * bind-mounted import a fileset digest), so the fallback is the same normalized upstream
 * identity at approximately the same reported size (or the same final name segment — DMR's
 * `ai/<name>` catalog prefix vs the hub org), or with a size unreported on either side under
 * exact identity (a container-derived instance after a Worker restart carries none). This is a presentation
 * grouping only, never byte identity: import and sharing decisions stay with the Worker's
 * digest machinery, and every folded instance keeps its own actions and chips. A shared
 * repository segment folds even with a size unreported on either side (a sizeless vLLM
 * instance beside DMR's catalog tag); differing reported sizes separate every name rule.
 */
export function modelsRepresentSameWeights(a: LocalAiModelReport, b: LocalAiModelReport): boolean {
  if (a.digest !== undefined && b.digest !== undefined && a.digest === b.digest) return true;
  if (a.storePath !== undefined && a.storePath === b.storePath) return true;
  // Hipfire serves its own converted MQ/HFQ bytes, never the GGUF/safetensors source another
  // engine serves: folding one into the other's entry would promise the byte sharing those
  // engines do not have (serving the base model elsewhere is a separate pull of its own bytes).
  if ((a.engine === "hipfire") !== (b.engine === "hipfire")) return false;
  const sizesKnown = a.sizeBytes !== undefined && b.sizeBytes !== undefined;
  const sizesMatch = sizesKnown && sizesApproximatelyEqual(a.sizeBytes ?? 0, b.sizeBytes ?? 0);
  // Genuinely different reported sizes separate any later rule: differing bytes are a
  // different quant or revision, whatever the names share.
  if (sizesKnown && !sizesMatch) return false;
  const slugA = upstreamModelSlug(a);
  const slugB = upstreamModelSlug(b);
  if (slugA === slugB) return true;
  const segmentA = repoSegmentSlug(a);
  const segmentB = repoSegmentSlug(b);
  // A shared repository segment groups even with a size unreported on one side: DMR's
  // `ai/<repo>` catalog tag, the hub's `<org>/<repo>`, and a sizeless container slug
  // (`hf-co-<org>-<repo>`, whose segment carries the org as leading tokens the suffix
  // comparison absorbs) are one model entry. A quant-suffixed segment (`<repo>-q4-k-m`)
  // groups with its bare repository segment only when both sizes are reported and match
  // (above), so a sizeless quant tag never folds into the bare repository by spelling alone.
  const segmentShared =
    segmentA === segmentB || segmentA.endsWith(`-${segmentB}`) || segmentB.endsWith(`-${segmentA}`);
  if (segmentShared) return true;
  if (segmentA.startsWith(`${segmentB}-`) || segmentB.startsWith(`${segmentA}-`)) return sizesKnown;
  return sizesKnown && slugA.split("-").at(-1) === slugB.split("-").at(-1);
}

/**
 * Fold reported instances into same-weights groups, preserving list order (a group takes its
 * first member's position; the panel picks the loaded instance, else the first, as primary).
 * Instances nothing proves same stay separate groups, exactly as they listed before.
 */
export function groupModelInstances(models: readonly LocalAiModelReport[]): LocalAiModelReport[][] {
  const groups: LocalAiModelReport[][] = [];
  for (const model of models) {
    const group = groups.find((candidate) =>
      candidate.some((member) => modelsRepresentSameWeights(member, model)),
    );
    if (group) group.push(model);
    else groups.push([model]);
  }
  return groups;
}

/**
 * The instance a folded entry presents as primary: a loaded copy when one exists, else any
 * known-state instance, else the first — so an unknown residency never becomes the entry's
 * headline state while a sibling reports one honestly.
 */
export function primaryInstanceForGroup(
  group: readonly LocalAiModelReport[],
): LocalAiModelReport | undefined {
  return (
    group.find((entry) => entry.state === "loaded") ??
    group.find((entry) => entry.state !== "unknown") ??
    group[0]
  );
}

/**
 * Backend chips for a folded group entry: the primary's chips, with every folded instance
 * present on its engine with its own state (replacing any available/missing chip for it), so
 * one entry names each runner holding the weights itself.
 */
export function backendChipsForGroup(
  primary: LocalAiModelReport,
  instances: readonly LocalAiModelReport[],
  engines: readonly LocalAiEngineReport[],
  allModels: readonly LocalAiModelReport[],
): BackendChip[] {
  const chips = backendChipsFor(primary, engines, allModels);
  for (const instance of instances) {
    if (instance === primary) continue;
    const present: BackendChip = {
      engine: instance.engine,
      label: presentChipLabel(instance.engine, instance.state),
      kind: "present",
    };
    const index = chips.findIndex((chip) => chip.engine === instance.engine);
    if (index >= 0) chips[index] = present;
    else chips.push(present);
  }
  return chips;
}

/** How a backend stands for one entry's Load button menu: holding the weights, importable, or missing. */
export type EngineLoadCandidateKind = "present" | "import" | "missing";

/**
 * One entry in a model row's Load-button engine menu (see `engineLoadCandidates`): the backend,
 * how it stands for these weights, and the instance or pull reference its selection acts on.
 */
export interface EngineLoadCandidate {
  engine: LocalAiEngine;
  engineReport: LocalAiEngineReport;
  kind: EngineLoadCandidateKind;
  /** The instance holding the weights on this backend (present candidates only). */
  model?: LocalAiModelReport;
  /** Pull reference for the import-then-load selection (import candidates only). */
  reference?: string;
  /** Why the backend is missing, in words (missing candidates only). */
  reason?: string;
}

const candidateKindRank: Record<EngineLoadCandidateKind, number> = {
  present: 0,
  import: 1,
  missing: 2,
};

/**
 * Every backend a folded entry's Load button can offer, computed from the report alone: the
 * candidates behind its chips, in menu order (present first, then importable, then missing).
 * Present candidates carry their instance; available backends that can serve the format carry
 * the pull reference that imports the existing weights (custom-image excepted — its pull is by
 * declaration, not by reference — and references with no owner segment omitted, exactly as the
 * old overflow actions omitted them); missing backends carry their reason so the menu can name
 * them disabled instead of hiding them. A backend no chip names never appears.
 */
export function engineLoadCandidates(
  primary: LocalAiModelReport,
  instances: readonly LocalAiModelReport[],
  engines: readonly LocalAiEngineReport[],
  allModels: readonly LocalAiModelReport[],
): EngineLoadCandidate[] {
  const chips = backendChipsForGroup(primary, instances, engines, allModels);
  const reference = primary.endpoint?.upstreamModelId ?? primary.modelId;
  const candidates: EngineLoadCandidate[] = [];
  for (const chip of chips) {
    const engineReport = engines.find((entry) => entry.engine === chip.engine);
    if (!engineReport) continue;
    if (chip.kind === "present") {
      const model =
        instances.find((entry) => entry.engine === chip.engine) ??
        (primary.digest !== undefined
          ? allModels.find(
              (entry) => entry.engine === chip.engine && entry.digest === primary.digest,
            )
          : undefined);
      if (model) candidates.push({ engine: chip.engine, engineReport, kind: "present", model });
      continue;
    }
    if (chip.kind === "missing") {
      candidates.push({
        engine: chip.engine,
        engineReport,
        kind: "missing",
        reason: unavailableReasonLabel(engineReport.reason),
      });
      continue;
    }
    if (chip.engine === "custom-image" || !reference.includes("/")) continue;
    if (instances.some((entry) => entry.engine === chip.engine)) continue;
    candidates.push({ engine: chip.engine, engineReport, kind: "import", reference });
  }
  return candidates.sort((a, b) => candidateKindRank[a.kind] - candidateKindRank[b.kind]);
}

/**
 * One candidate's VRAM fit in selector words: its estimated basis at that backend's
 * saved/served context against this Worker's total VRAM, `~` where KV evidence sizes it and
 * `at least` for the weights-only lower bound — the same figures the load dialog's fit meter
 * shows for that backend, named beside its selector row before it is chosen. `undefined` when
 * either figure is unknown.
 */
export function candidateFitText(
  model: LocalAiModelReport,
  engineReport: LocalAiEngineReport,
  savedProfile: LocalAiTuningProfile | undefined,
  hardware: LocalAiHardwareFigures | undefined,
  facts?: EffectiveModelFacts,
): string | undefined {
  const endpoint = model.endpoint ?? engineReport.endpoint;
  const context = sizingContextFor({
    chosenContextLength: endpoint?.contextLength ?? savedProfile?.contextLength,
    servedContextLength: model.contextLength,
    trainedMaxContext: sizingTrainedContextFor(
      engineReport.engine,
      facts?.trainedMaxContext ?? model.trainedMaxContext,
      model.modelId,
    ),
  });
  const estimate = estimateFootprint({
    weightsBytes: facts?.weightsBytes ?? model.sizeBytes,
    measuredFootprintBytes: facts?.measuredFootprintBytes ?? model.measuredFootprintBytes,
    kv: facts?.kv ?? model.kv,
    contextLength: context,
    kvCacheDtype: effectiveKvCacheDtype(
      engineReport.engine,
      savedProfile?.kvCacheDtype,
      facts?.kvCacheDtype ?? model.kvCacheDtype,
    ),
  });
  const basis = estimate.maxBytes ?? estimate.minBytes;
  if (basis === undefined || hardware?.vramBytes === undefined) return undefined;
  const prefix = estimate.known ? "~" : "at least ";
  return `${prefix}${formatBytes(basis)} of ${formatBytes(hardware.vramBytes)} VRAM`;
}

/** The estimate facts a load sizes from: weights size, KV evidence, and trained maximum. */
export interface EffectiveModelFacts {
  weightsBytes?: number;
  /**
   * The chosen instance's own measured footprint, when reported. Never a sibling's: a
   * measured load is one engine's behavior on this machine, and folding it into another
   * backend's fit would price that backend with this one's loader.
   */
  measuredFootprintBytes?: number;
  /** The chosen instance's own daemon-reported KV mode, when reported (never a sibling's). */
  kvCacheDtype?: string;
  kv?: EstimateKvEvidence;
  trainedMaxContext?: number;
}

/**
 * The facts a load on one instance sizes its fit from: its own reported facts first, then any
 * folded sibling serving the same weights. A Docker-backed instance listed container-derived
 * after a Worker restart reports no size (its persisted facts key by hub reference), while its
 * Docker Model Runner sibling reports the human size — the fit must draw from the weights the
 * group demonstrably shares, never collapse to "footprint unknown" for one backend alone.
 */
export function effectiveModelFacts(
  model: LocalAiModelReport,
  siblings: readonly LocalAiModelReport[],
): EffectiveModelFacts {
  const firstKnown = <K extends "sizeBytes" | "kv" | "trainedMaxContext">(
    key: K,
  ): LocalAiModelReport[K] | undefined =>
    model[key] ?? siblings.find((entry) => entry[key] !== undefined)?.[key];
  return {
    weightsBytes: firstKnown("sizeBytes"),
    measuredFootprintBytes: model.measuredFootprintBytes,
    kvCacheDtype: model.kvCacheDtype,
    kv: firstKnown("kv"),
    trainedMaxContext: firstKnown("trainedMaxContext"),
  };
}

/**
 * Whether an operation row would only repeat what a model row already shows: an in-flight model
 * whose lifecycle state the row carries (unless the operation carries a pull percentage only it
 * shows), or any failure for a model that has a row — the row carries that failure's code,
 * captured engine output, and install retry itself (the panel passes the operation to it), so a
 * separate operation box would announce the same failure twice beside the notification that
 * already announced it. A failed operation with no matching model (an engine-wide install, a
 * pull that never listed a model) is not covered and keeps its row. Succeeded operations are
 * filtered by the caller before this matters.
 */
export function operationCoveredByModelRow(
  operation: LocalAiOperationReport,
  models: readonly LocalAiModelReport[],
): boolean {
  if (!operation.modelId || !operation.engine) return false;
  const model = models.find(
    (entry) => entry.engine === operation.engine && entry.modelId === operation.modelId,
  );
  if (!model) return false;
  if (operation.state === "failed") return true;
  if (operation.state === "pending" || operation.state === "running") {
    const inFlight =
      model.state === "pulling" ||
      model.state === "starting" ||
      model.state === "stopping" ||
      model.state === "removing";
    return inFlight && operation.progressPercent === undefined;
  }
  return false;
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
 * declaration's container and image. Hipfire joins them only in Docker run mode (its
 * container and image are Radium's to remove; the saved run mode decides, and a report alone
 * has none): in binary mode its install is the vendor installer's, so removal stays owner
 * instructions. Everything else is owner instructions.
 */
export function showUninstallFor(
  engineReport: LocalAiEngineReport,
  modelId?: string,
  runMode?: "binary" | "docker",
): boolean {
  if (engineReport.engine === "vllm-docker" || engineReport.engine === "ollama") return true;
  if (engineReport.engine === "hipfire") return runMode === "docker";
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
  /** The full declaration for Default loads… (custom rows reported as models only). */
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
  /** Whether KV evidence sized the estimate; false reads the basis as a lower bound. */
  known: boolean;
  /** Weights term behind the basis, when the model reports a size. */
  weightsBytes?: number;
  /** KV term behind the basis, when sized. */
  kvBytes?: number;
  /** Context the KV term was sized at, when sized. */
  sizingContextLength?: number;
  /** Saved GPU-memory-utilization share the fit budgets against, when one is saved. */
  gpuMemoryUtilization?: number;
  /** Budget in bytes (the utilization share of the selected VRAM); absent reads against the full card. */
  budgetBytes?: number;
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
  /**
   * Saved GPU-memory-utilization share (0–1): the engine treats it as a hard cap, so the fit
   * budgets against that share of the selected VRAM rather than the whole card. Absent keeps
   * the full-card comparison (the effective engine default varies by build).
   */
  gpuMemoryUtilization?: number;
}): LoadFit {
  const { estimate, hardware, distribution } = input;
  const basis = estimate.maxBytes ?? estimate.minBytes;
  const { selectedVramBytes, gpuCount } = selectedGpuFigures(hardware, distribution);
  const budgetBytes =
    selectedVramBytes !== undefined && input.gpuMemoryUtilization !== undefined
      ? Math.floor(selectedVramBytes * input.gpuMemoryUtilization)
      : undefined;
  const comparedBytes = budgetBytes ?? selectedVramBytes;
  const perGpuBytes =
    distribution.method === "tensor" && gpuCount > 1 && basis !== undefined
      ? Math.ceil(basis / gpuCount)
      : undefined;
  const result: LoadFit = {
    headline: "",
    verdict: "unknown",
    basisBytes: basis,
    selectedVramBytes,
    perGpuBytes,
    gpuCount,
    known: estimate.known,
    weightsBytes: estimate.weightsBytes,
    kvBytes: estimate.kvBytes,
    sizingContextLength: estimate.contextLength,
    ...(input.gpuMemoryUtilization !== undefined
      ? { gpuMemoryUtilization: input.gpuMemoryUtilization }
      : {}),
    ...(budgetBytes !== undefined ? { budgetBytes } : {}),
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
  if (selectedVramBytes === undefined || comparedBytes === undefined) {
    result.headline = `${size} estimated footprint${span} — this Worker's GPU VRAM is unknown`;
    return result;
  }
  const budgetLabel =
    budgetBytes !== undefined
      ? `${Math.round((input.gpuMemoryUtilization ?? 1) * 100)}% utilization budget (~${formatBytes(budgetBytes)})`
      : `selected ${formatBytes(selectedVramBytes)} VRAM`;
  if (basis <= comparedBytes) {
    result.verdict = "fits";
    result.headline = `${size}${span} — fits the ${budgetLabel}`;
    return result;
  }
  const over = basis - comparedBytes;
  const freeRamBytes = hardware?.freeRamBytes;
  if (freeRamBytes !== undefined && basis <= comparedBytes + freeRamBytes) {
    result.verdict = "spill";
    result.headline = `${size}${span} — ~${formatBytes(over)} would spill from the ${budgetLabel} to system RAM`;
    return result;
  }
  result.verdict = "shortfall";
  result.headline =
    freeRamBytes !== undefined
      ? `${size}${span} — exceeds the ${budgetLabel} + free RAM by ~${formatBytes(over - freeRamBytes)}`
      : `${size}${span} — exceeds the ${budgetLabel}`;
  return result;
}

/**
 * The breakdown line behind a fit, for the quiet text under its meter: the weights and KV terms
 * at the sizing context when KV evidence sized the estimate, or the weights-only lower bound
 * named as such. `null` when the model reports no weights to break down.
 */
export function fitBreakdownLine(fit: LoadFit): string | null {
  if (fit.weightsBytes === undefined) return null;
  const reservation =
    fit.budgetBytes !== undefined && fit.gpuMemoryUtilization !== undefined
      ? ` · vLLM reserves up to ${Math.round(fit.gpuMemoryUtilization * 100)}% of the card — the rest stays spare`
      : "";
  if (fit.kvBytes !== undefined && fit.sizingContextLength !== undefined) {
    return `Weights ${formatBytes(fit.weightsBytes)} + KV ${formatBytes(fit.kvBytes)} for one request at ${formatContextLength(fit.sizingContextLength)} · estimate includes runtime overhead${reservation}`;
  }
  return `Weights only — KV evidence unknown${reservation}`;
}

/**
 * The figure a fit meter carries beside its bar: `~X of Y VRAM` for a KV-sized estimate, and
 * `at least X of Y VRAM` for the weights-only lower bound, so the bar never reads a floor as a
 * measurement. `null` when either figure is unknown (no bar can be drawn).
 */
export function fitMeterValueText(fit: LoadFit): string | null {
  const denominator = fit.budgetBytes ?? fit.selectedVramBytes;
  if (fit.basisBytes === undefined || denominator === undefined) return null;
  const prefix = fit.known ? "~" : "at least ";
  const unit = fit.budgetBytes !== undefined ? "budget" : "VRAM";
  return `${prefix}${formatBytes(fit.basisBytes)} of ${formatBytes(denominator)} ${unit}`;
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
      return "Install Hipfire on this machine — its installer downloads the AMD GPU kernels for your card — then try Install again. Or set Run mode to Docker in Default loads… to run the published Hipfire image instead.";
    case "vllm-docker":
    case "custom-image":
      if (reason === "docker-permission-denied") {
        return sudoCredentialStored
          ? "Docker is installed, but the sudo password stored on this Worker did not unlock it. Update it in Settings → Workers."
          : "Docker is installed, but this Worker cannot access it. Use a one-time sudo password to pull the image, or store a sudo password in Settings → Workers for ongoing Docker access.";
      }
      return reason === "docker-unavailable"
        ? "Install Docker on this machine, then Install again — Radium pulls the engine image for you."
        : "Install pulls the runtime image this engine starts from.";
    case "ollama":
      return "Install fetches the user-space Ollama binary into this Worker's state directory — no sudo needed. Or set Run mode to Docker in Default loads… to run the official Ollama image instead.";
    default:
      return null;
  }
}

/**
 * Guidance for a failure whose captured engine output names the trust-remote-code refusal:
 * Docker Model Runner removed that override from its runtime-flag allowlist upstream, so no
 * setting enables it there — the same model on vLLM (Docker) enables it with its per-model
 * Trust remote code choice (`--trust-remote-code`) instead. `null` when the excerpt does not
 * name that refusal.
 */
export function trustRemoteCodeHint(detail: readonly string[] | undefined): string | null {
  if (detail === undefined || !detail.some((line) => line.includes("trust_remote_code"))) {
    return null;
  }
  return "This model needs custom code Docker Model Runner refuses to run — it removed the trust-remote-code override upstream, so nothing here can enable it there. Pull the model with vLLM (Docker) instead, then enable Trust remote code in its load settings (it passes --trust-remote-code) before loading.";
}

/**
 * Guidance for a KV-cache-space refusal: vLLM's startup check prints the estimated maximum
 * model length that fits the KV cache memory actually available on this machine inside the
 * same long refusal line, so the guidance lifts that measured number (never one Radium
 * computes) and names it as the context to set. `null` when the excerpt carries no such
 * estimate.
 */
export function kvCacheSpaceHint(detail: readonly string[] | undefined): string | null {
  if (detail === undefined) return null;
  for (const line of detail) {
    if (!line.includes("KV cache is needed")) continue;
    const match = /estimated maximum model length is ([\d,]+)/.exec(line);
    const estimated = match?.[1];
    if (estimated === undefined) continue;
    const estimatedTokens = Number(estimated.replaceAll(",", ""));
    if (!Number.isInteger(estimatedTokens) || estimatedTokens <= 0) continue;
    return `This load's context length needs more KV cache than the available memory holds — lower the model's context length to at most ${formatContextLength(estimatedTokens)} in its load settings (vLLM's estimated maximum for the currently available KV cache), or raise the GPU memory budget (higher GPU memory utilization, or a larger explicit KV cache size under Advanced Options) to fit a longer one.`;
  }
  return null;
}

/**
 * Guidance for an extensible-KV-cache refusal: current vLLM builds size the cache after
 * warmup and keep a fixed safety margin (a build/platform-dependent floor, plus a share of
 * the measured transient peak) free beside the model, so on a tight card the margin alone
 * can leave room for zero KV blocks at any utilization — the footprint fit is right and no
 * budget fixes it. The remedy is the engine's own classic sizing, one launch flag away,
 * already passable through Extra launch arguments; the guidance names it and, when the
 * excerpt carries the usage line, quotes the classic KV byte count vLLM itself suggested
 * for this budget. `null` when the excerpt carries no such refusal.
 */
export function extensibleKvCacheHint(detail: readonly string[] | undefined): string | null {
  if (detail === undefined) return null;
  if (!detail.some((line) => line.includes("No available memory for the cache blocks"))) {
    return null;
  }
  let suggestion = "";
  for (const line of detail) {
    const match = /--kv-cache-memory=(\d+)/.exec(line);
    const suggested = match?.[1];
    if (suggested === undefined) continue;
    const bytes = Number(suggested);
    if (Number.isSafeInteger(bytes) && bytes >= 0) {
      suggestion = ` vLLM's own startup line suggests ${formatBytes(bytes)} of KV cache at this budget in classic sizing.`;
    }
    break;
  }
  return `This load failed in vLLM's extensible KV cache: after warmup it keeps a fixed safety margin free beside the model, and on this GPU that margin alone leaves no room for any KV cache blocks — no utilization value changes that. Turn on the Disable extensible KV cache switch under Advanced Options in the load settings and load again; the classic cache sizes KV from what the budget leaves after the weights.${suggestion}`;
}

/**
 * Guidance for a launch rejected over a parser name: current vLLM builds register parsers
 * per model family in the image itself, and a name the installed build lacks (a model card
 * can name a parser from a newer or custom build) fails startup naming every valid choice.
 * The remedy is the substitution the formats dictate: a model whose prompt opens `<think>`
 * wants the `deepseek_r1` reasoning parser, and the XML `<tool_call><function=…><parameter=…>`
 * tool format is the `qwen3_xml` tool parser. `null` when the excerpt carries no such refusal.
 */
export function invalidParserHint(detail: readonly string[] | undefined): string | null {
  if (detail === undefined) return null;
  const rejected =
    detail.some((line) => line.includes("invalid tool call parser")) ||
    detail.some((line) => line.includes("invalid reasoning parser"));
  if (!rejected) return null;
  return "vLLM rejected the parser name — this build ships no parser by that name (its startup output lists the valid ones). Pick a parser the installed build lists: deepseek_r1 splits <think> reasoning from the answer, and qwen3_xml parses the XML <tool_call><function=…> tool format.";
}

/**
 * The saved-profile load migration for the launch switches and reasoning parser: a hand-typed
 * copy of either flag (or a `--reasoning-parser <name>` pair) in Extra launch arguments opens
 * in its control instead of duplicated, and the remaining arguments are what the Extra field
 * starts from. Absent fields read as the Radium defaults (extensible cache disabled unless
 * explicitly saved off — a hand-typed positive flag saves off too; enforce-eager off unless
 * saved or hand-typed on; no reasoning parser).
 */
export function migrateLaunchSwitches(input: {
  disableExtensibleKvCache?: boolean;
  enforceEager?: boolean;
  reasoningParser?: string;
  toolCallParser?: string;
  extraArgs?: readonly string[];
}): {
  disableExtensibleKvCache: boolean;
  enforceEager: boolean;
  reasoningParser: string | undefined;
  toolCallParser: string | undefined;
  extraArgs: string[];
} {
  const savedExtraArgs = input.extraArgs ?? [];
  // A hand-typed `--reasoning-parser <name>` (or `=` form) in Extra launch arguments opens
  // in the Reasoning parser field instead of duplicated; the next token is its value. The
  // tool-call parser migrates the same way, and its mandatory `--enable-auto-tool-choice`
  // companion is stripped only when a parser (saved or hand-typed) lands in the field —
  // alone it stays in Extra arguments, launching exactly as hand-typed.
  let parsedReasoningParser: string | undefined;
  let parsedToolCallParser: string | undefined;
  const remainingArgs: string[] = [];
  for (let index = 0; index < savedExtraArgs.length; index += 1) {
    const arg = savedExtraArgs[index] ?? "";
    if (arg === "--reasoning-parser") {
      parsedReasoningParser = savedExtraArgs[index + 1] ?? parsedReasoningParser;
      index += 1;
      continue;
    }
    if (arg.startsWith("--reasoning-parser=")) {
      parsedReasoningParser = arg.slice("--reasoning-parser=".length) || parsedReasoningParser;
      continue;
    }
    if (arg === "--tool-call-parser") {
      parsedToolCallParser = savedExtraArgs[index + 1] ?? parsedToolCallParser;
      index += 1;
      continue;
    }
    if (arg.startsWith("--tool-call-parser=")) {
      parsedToolCallParser = arg.slice("--tool-call-parser=".length) || parsedToolCallParser;
      continue;
    }
    if (
      arg !== "--enforce-eager" &&
      arg !== "--no-enable-extensible-kv-cache" &&
      arg !== "--enable-extensible-kv-cache"
    ) {
      remainingArgs.push(arg);
    }
  }
  const toolCallParser = input.toolCallParser ?? parsedToolCallParser;
  return {
    disableExtensibleKvCache:
      input.disableExtensibleKvCache === false ||
      savedExtraArgs.includes("--enable-extensible-kv-cache")
        ? false
        : true,
    enforceEager: input.enforceEager === true || savedExtraArgs.includes("--enforce-eager"),
    reasoningParser: input.reasoningParser ?? parsedReasoningParser,
    toolCallParser,
    extraArgs:
      toolCallParser !== undefined
        ? remainingArgs.filter((arg) => arg !== "--enable-auto-tool-choice")
        : remainingArgs,
  };
}

/** Configuration fields a model's engine actually applies; anything else is not offered as working. */
export interface LocalAiConfigFields {
  /** Load-time context knob exists (vLLM `--max-model-len`, Ollama `num_ctx`, Hipfire `--max-seq`). */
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
  /** Idle-unload timeout choice exists (Hipfire only; its daemon unloads idle models itself). */
  idleTimeout: boolean;
  /** Per-model `--trust-remote-code` choice exists (vLLM (Docker) only; DMR removed the override upstream). */
  trustRemoteCode: boolean;
  /** Explicit KV cache size in bytes exists (vLLM (Docker) only). */
  kvCacheMemoryBytes: boolean;
  /** Disable-extensible-KV-cache switch exists (vLLM (Docker) only; classic sizing is the default). */
  disableExtensibleKvCache: boolean;
  /** Enforce-eager switch exists (vLLM (Docker) only). */
  enforceEager: boolean;
  /** Reasoning parser choice exists (vLLM (Docker) only; splits thinking from the answer). */
  reasoningParser: boolean;
  /** Tool-call parser choice exists (vLLM (Docker) only; structured tool calls). */
  toolCallParser: boolean;
}

/** The inline-config field set per engine (mirrors what each adapter consumes at load/start). */
export const configFieldsFor: Record<LocalAiEngine, LocalAiConfigFields> = {
  "docker-model-runner": {
    // DMR configures both of its backends per model (`_configure` context-size: llama.cpp
    // `--ctx-size` for GGUF, vLLM `--max-model-len` for safetensors), so context is a real
    // load-time knob there like everywhere else it is offered.
    context: true,
    kvCacheDtype: false,
    device: false,
    image: false,
    gpuFlags: false,
    extraArgs: false,
    maxNumSeqs: false,
    keepAlive: false,
    runMode: false,
    idleTimeout: false,
    trustRemoteCode: false,
    kvCacheMemoryBytes: false,
    disableExtensibleKvCache: false,
    enforceEager: false,
    reasoningParser: false,
    toolCallParser: false,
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
    idleTimeout: false,
    trustRemoteCode: true,
    kvCacheMemoryBytes: true,
    disableExtensibleKvCache: true,
    enforceEager: true,
    reasoningParser: true,
    toolCallParser: true,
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
    idleTimeout: false,
    trustRemoteCode: false,
    kvCacheMemoryBytes: false,
    disableExtensibleKvCache: false,
    enforceEager: false,
    reasoningParser: false,
    toolCallParser: false,
  },
  hipfire: {
    // Hipfire sizes KV at serve start: a saved context rides `--max-seq` and a saved
    // precision rides `--kv-mode` on the next daemon (re)start, like its idle timeout.
    context: true,
    kvCacheDtype: true,
    device: false,
    image: true,
    gpuFlags: false,
    extraArgs: false,
    maxNumSeqs: false,
    keepAlive: false,
    runMode: true,
    idleTimeout: true,
    trustRemoteCode: false,
    kvCacheMemoryBytes: false,
    disableExtensibleKvCache: false,
    enforceEager: false,
    reasoningParser: false,
    toolCallParser: false,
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
    idleTimeout: false,
    trustRemoteCode: false,
    kvCacheMemoryBytes: false,
    disableExtensibleKvCache: false,
    enforceEager: false,
    reasoningParser: false,
    toolCallParser: false,
  },
};
