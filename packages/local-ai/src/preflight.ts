/*
 * Preflight verdicts (tasks 1.9/1.12): pure, synchronous arithmetic over a resolved reference, the
 * chosen variant, detected engines, capability matrices, target-root free space, and the machine
 * snapshot. The verdict is advisory and labelled: unknown hardware degrades sufficiency to
 * `unknown` and never blocks a pull, and a footprint without KV evidence is a weights-only lower
 * bound (`footprintKnown: false`), never a precise-looking number.
 */

import type { LocalAiErrorCode } from "./errors.js";
import type {
  EngineCapabilityMatrix,
  EngineDetection,
  EngineId,
  HardwareSnapshot,
  HipfireFit,
  KvEvidence,
  ResolvedReference,
  ResolvedVariant,
  UnavailableReason,
} from "./types.js";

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

/** Runtime-overhead multiplier applied to a KV-sized footprint estimate. */
export const PREFLIGHT_OVERHEAD_MULTIPLIER = 1.15;
/** Fixed runtime overhead added on top of the multiplied footprint estimate. */
export const PREFLIGHT_FIXED_OVERHEAD_BYTES = 512 * 1024 * 1024;

/** Sufficiency of the estimated footprint against disk and combined memory, unknowns labelled. */
export type PreflightSufficiency =
  | "fits_gpu"
  | "fits_with_offload"
  | "insufficient_memory"
  | "insufficient_disk"
  | "engine_missing"
  | "unsupported_format"
  | "unknown";

/** One engine that can serve the resolved format, available on this machine or not. */
export interface PreflightServingEngine {
  engine: EngineId;
  available: boolean;
  reason?: UnavailableReason;
}

/**
 * A local-import cost hint from the digest index: the weights already exist on this machine under
 * `sourceEngine`, so the pull becomes an import costing `addedBytes` at the target store.
 */
export interface PreflightImportHint {
  sourceEngine: EngineId;
  digest: string;
  addedBytes: number;
  crossFilesystem: boolean;
}

/** Everything a preflight verdict is computed from. Matrices cover every engine, installed or not. */
export interface PreflightInput {
  resolution: ResolvedReference;
  /** The chosen variant (see `selectVariant`); null/undefined leaves weights and storage unknown. */
  variant?: ResolvedVariant | null;
  contextLength?: number;
  experimentalContext?: boolean;
  storeRoot?: string;
  engines: EngineCapabilityMatrix[];
  detections: EngineDetection[];
  /** Null or partial snapshots degrade memory sufficiency to `unknown`; they never block pulls. */
  hardware?: HardwareSnapshot | null;
  /** Free bytes at the target store root when measured; the snapshot's figure is the fallback. */
  diskFreeBytes?: number;
  importHint?: PreflightImportHint;
  hipfireFit?: HipfireFit;
  kvCacheDtype?: string;
}

/**
 * The preflight verdict, mirroring the wire preflight shape minus the client id the Worker adds.
 * `footprintMaxBytes` is null exactly in the weights-only unknown-range band, and absent when the
 * weights themselves are unknown.
 */
export interface PreflightVerdict {
  reference: string;
  variantId?: string;
  contextLength?: number;
  experimentalContext?: boolean;
  storeRoot?: string;
  servingEngines: PreflightServingEngine[];
  storageBytes?: number;
  footprintMinBytes?: number;
  footprintMaxBytes?: number | null;
  footprintKnown: boolean;
  vramBytes?: number;
  freeRamBytes?: number;
  spillBytes?: number;
  diskFreeBytes?: number;
  sufficiency: PreflightSufficiency;
  hardwareKnown: boolean;
  import?: PreflightImportHint;
  evidence: string[];
  errorCode?: LocalAiErrorCode;
}

/** A sized footprint band: exact when KV evidence sizes it, a labelled lower bound otherwise. */
interface FootprintBand {
  minBytes?: number;
  maxBytes?: number | null;
  known: boolean;
}

/** Memory facts joined with the footprint estimate: what fits, what spills, what is unknown. */
interface MemoryFit {
  vramBytes?: number;
  freeRamBytes?: number;
  known: boolean;
  estimate?: number;
  spillBytes?: number;
}

/** The fields evidence strings are drawn from; bounded to the wire evidence limits on return. */
interface EvidenceInput {
  format?: string;
  servingEngines: readonly PreflightServingEngine[];
  storageBytes?: number;
  importHint?: PreflightImportHint;
  weightsBytes?: number;
  footprintKnown: boolean;
  kvBytes?: number;
  kvCacheDtype?: string;
  hardwareKnown: boolean;
  insufficientDisk: boolean;
  spillBytes?: number;
  contextLength?: number;
  trainedMaxContext?: number;
  experimentalContext?: boolean;
}

/** Hipfire's VMM token stride includes scales per head, not just the packed elements. */
function axisBytes(name: string, width: number, hipfire: boolean): number {
  if (name === "fp8") return width + (hipfire ? 2 : 0);
  if (name === "fp8_e4m3" || name === "fp8_e5m2") return width;
  if (name === "f32" || name === "float32") return width * 4;
  if (name === "q8" || name === "q8_0" || name === "int8") return Math.ceil(width / 32) * 34;
  const packed = /^(?:fwht|asym|turbo|lloyd)([234])$/.exec(name);
  if (packed) return 4 + Math.ceil((width * Number(packed[1])) / 8);
  return width * 2;
}

/** Full-attention K and V strides. Packed K presets use Q8 values unless explicitly split. */
export function kvBytesPerToken(kv: KvEvidence, kvCacheDtype?: string, engine?: EngineId): number {
  const hipfire = engine === "hipfire";
  const mode = kvCacheDtype?.trim().toLowerCase();
  const layout = hipfire && (!mode || mode === "auto") ? "q8" : (mode ?? "");
  const [k = "", v] = layout.replace(/\bturbo\b/g, "fwht3").split(/\s*\+\s*/);
  const value = v ?? (/^(fwht|asym|turbo)[234]$/.test(k) ? "q8" : k);
  return (
    kv.layers *
    kv.kvHeads *
    (axisBytes(k, kv.headDim, hipfire) + axisBytes(value, kv.headDim, hipfire))
  );
}

/** Full-window cache cost, not the pages currently resident. */
export function kvCacheBytes(
  kv: KvEvidence,
  tokens: number,
  kvCacheDtype?: string,
  engine?: EngineId,
): number {
  return tokens > 0 ? Math.ceil(tokens * kvBytesPerToken(kv, kvCacheDtype, engine)) : 0;
}

/**
 * Whether a context choice must be refused: beyond the trained maximum without the experimental
 * (rope-scaling) acknowledgement. Unknown trained maxima and contexts within them are not refused
 * here; sizing unknowns are labelled in the verdict instead.
 */
export function contextRefusal(
  resolution: ResolvedReference,
  contextLength?: number,
  experimentalContext?: boolean,
): "beyond-trained" | null {
  if (contextLength === undefined || resolution.trainedMaxContext === undefined) {
    return null;
  }
  if (contextLength > resolution.trainedMaxContext && experimentalContext !== true) {
    return "beyond-trained";
  }
  return null;
}

/**
 * Compute the preflight verdict for a resolved reference at the chosen variant and context.
 *
 * Sufficiency decides in this order: `unsupported_format` (no format evidence, or no engine
 * matrix serves the format) → `engine_missing` (a matrix serves it, but no serving engine is
 * detected available) → `insufficient_disk` (measured storage, or import added bytes, exceeds
 * measured free space) → memory, where unknown hardware or unknown weights yield `unknown`, and
 * a known estimate compares against VRAM alone, then VRAM plus free RAM with the overflow named
 * as `spillBytes`. With KV evidence and a context, the estimate is the band maximum
 * (`ceil((weights + KV) × 1.15) + 512 MiB`); without KV evidence it is the weights-only lower
 * bound, so a fitting verdict still carries `footprintKnown: false`. Beyond-trained contexts do
 * not change sufficiency — the evidence names the requirement and `contextRefusal` is the gate.
 */
export function computePreflight(input: PreflightInput): PreflightVerdict {
  const format = input.variant?.format ?? input.resolution.format;
  const weightsBytes = input.variant?.sizeBytes;
  const servingEngines = servingEnginesFor(format, input.engines, input.detections);

  const hipfire = format === "hipfire";
  let contextLength = input.contextLength;
  if (hipfire && contextLength === undefined && (input.hipfireFit || input.resolution.kv)) {
    contextLength = Math.min(
      input.hipfireFit?.contextLength ?? hipfireTagDefaultContextLength(input.resolution.reference),
      input.resolution.trainedMaxContext ?? HIPFIRE_MAX_CONTEXT_LENGTH,
    );
  }
  const footprint = estimateFootprint({
    engine: hipfire ? "hipfire" : undefined,
    weightsBytes,
    kv: input.resolution.kv,
    contextLength,
    hipfireFit: input.hipfireFit,
    kvCacheDtype: input.kvCacheDtype,
  });

  const storageBytes = input.importHint !== undefined ? input.importHint.addedBytes : weightsBytes;
  const diskFreeBytes = input.diskFreeBytes ?? input.hardware?.diskFreeBytes;
  const insufficientDisk =
    diskFreeBytes !== undefined && storageBytes !== undefined && storageBytes > diskFreeBytes;

  const memory = memoryFit(input.hardware, footprint);
  const { vramBytes, freeRamBytes, known: hardwareKnown } = memory;
  const spillBytes = hipfire ? undefined : memory.spillBytes;

  const sufficiency = sufficiencyFor({
    format,
    servingEngines,
    insufficientDisk,
    estimate: memory.estimate,
    vramBytes,
    freeRamBytes,
  });
  const evidence = preflightEvidence({
    format,
    servingEngines,
    storageBytes,
    importHint: input.importHint,
    weightsBytes,
    footprintKnown: footprint.known,
    kvBytes: footprint.kvBytes,
    kvCacheDtype: footprint.kvCacheDtype,
    hardwareKnown,
    insufficientDisk,
    spillBytes,
    contextLength,
    trainedMaxContext: input.resolution.trainedMaxContext,
    experimentalContext: input.experimentalContext,
  });

  return {
    reference: input.resolution.reference,
    variantId: input.variant?.id,
    contextLength,
    experimentalContext: input.experimentalContext,
    storeRoot: input.storeRoot,
    servingEngines,
    storageBytes,
    footprintMinBytes: footprint.minBytes,
    footprintMaxBytes: footprint.minBytes === undefined ? undefined : footprint.maxBytes,
    footprintKnown: footprint.known,
    vramBytes,
    freeRamBytes,
    spillBytes,
    diskFreeBytes,
    sufficiency,
    hardwareKnown,
    import: input.importHint,
    evidence,
  };
}

/** Every matrix engine that serves `format`, with observed availability and its fixed reason. */
function servingEnginesFor(
  format: string | undefined,
  engines: readonly EngineCapabilityMatrix[],
  detections: readonly EngineDetection[],
): PreflightServingEngine[] {
  if (format === undefined) {
    return [];
  }
  const serving: PreflightServingEngine[] = [];
  for (const matrix of engines) {
    if (!matrix.formats.includes(format)) {
      continue;
    }
    const detection = detections.find((candidate) => candidate.engine === matrix.engine);
    const available = detection?.available ?? false;
    const entry: PreflightServingEngine = { engine: matrix.engine, available };
    if (!available) {
      entry.reason = detection?.reason ?? "not-installed";
    }
    serving.push(entry);
  }
  return serving;
}

/** Inputs shared by package preflight and interactive load previews. */
export interface FootprintInput {
  engine?: EngineId;
  weightsBytes?: number;
  measuredFootprintBytes?: number;
  hipfireFit?: HipfireFit;
  kv?: KvEvidence;
  contextLength?: number;
  kvCacheDtype?: string;
}

export interface FootprintEstimate extends FootprintBand {
  maxBytes: number | null;
  weightsBytes?: number;
  kvBytes?: number;
  kvCacheDtype?: string;
  contextLength?: number;
}

/** A projected stride is specific to its resolved mode, never a substitute for geometry. */
function cacheLayout(input: FootprintInput, projection?: HipfireFit) {
  let kvCacheDtype = input.kvCacheDtype?.trim().toLowerCase();
  if (input.engine === "hipfire" && (!kvCacheDtype || kvCacheDtype === "auto")) {
    kvCacheDtype = projection?.kvMode ?? "q8";
  }
  if (projection && projection.kvMode === kvCacheDtype) {
    return { kvCacheDtype, stride: projection.bytesPerToken };
  }
  const stride = input.kv && kvBytesPerToken(input.kv, kvCacheDtype, input.engine);
  return { kvCacheDtype, stride };
}

/** An engine projection already includes scratch and page rounding. Never tax it twice. */
export function estimateFootprint(input: FootprintInput): FootprintEstimate {
  const { weightsBytes, measuredFootprintBytes } = input;
  const projection = input.engine === "hipfire" ? input.hipfireFit : undefined;
  const contextLength = input.contextLength ?? projection?.contextLength;
  const base = projection?.baseBytes ?? measuredFootprintBytes ?? weightsBytes;
  if (base === undefined) return { known: false, maxBytes: null };
  const { stride, kvCacheDtype } = cacheLayout(input, projection);
  if (!stride || !contextLength || contextLength < 1) {
    return {
      minBytes: measuredFootprintBytes ?? weightsBytes ?? base,
      weightsBytes,
      maxBytes: null,
      known: false,
    };
  }
  const kvBytes = Math.ceil(stride * contextLength);
  const minBytes = base + kvBytes;
  let maxBytes = minBytes;
  if (!projection) {
    const multiplier = measuredFootprintBytes === undefined ? PREFLIGHT_OVERHEAD_MULTIPLIER : 1;
    maxBytes = Math.ceil(minBytes * multiplier) + PREFLIGHT_FIXED_OVERHEAD_BYTES;
  }
  return { minBytes, maxBytes, known: true, weightsBytes, kvBytes, contextLength, kvCacheDtype };
}

/** Largest supported 512-token step within the advisory budget, capped by the trained window. */
export function fittingHipfireContext(
  input: FootprintInput,
  budgetBytes: number,
  limit: number,
): number | undefined {
  let low = 0;
  let high = Math.floor(Math.min(limit, HIPFIRE_MAX_CONTEXT_LENGTH) / 512);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const { maxBytes } = estimateFootprint({
      ...input,
      engine: "hipfire",
      contextLength: mid * 512,
    });
    if (maxBytes === null) return undefined;
    if (maxBytes <= budgetBytes) low = mid;
    else high = mid - 1;
  }
  return low > 0 ? low * 512 : undefined;
}

/**
 * Join the hardware snapshot with the footprint band. The estimate is the band maximum when the
 * band is KV-sized, else its weights-only lower bound; spill is named only when hardware is fully
 * known (both VRAM and free RAM observed) and the estimate exceeds VRAM.
 */
function memoryFit(
  hardware: HardwareSnapshot | null | undefined,
  footprint: FootprintBand,
): MemoryFit {
  const vramBytes = hardware?.vramBytes;
  const freeRamBytes = hardware?.freeRamBytes;
  const known = vramBytes !== undefined && freeRamBytes !== undefined;
  const estimate = footprint.known
    ? (footprint.maxBytes ?? footprint.minBytes)
    : footprint.minBytes;
  const spillBytes =
    known && estimate !== undefined && vramBytes !== undefined && estimate > vramBytes
      ? estimate - vramBytes
      : undefined;
  return { vramBytes, freeRamBytes, known, estimate, spillBytes };
}

/** The sufficiency decision order: format support, engine presence, disk, then memory fit. */
function sufficiencyFor(args: {
  format?: string;
  servingEngines: readonly PreflightServingEngine[];
  insufficientDisk: boolean;
  estimate?: number;
  vramBytes?: number;
  freeRamBytes?: number;
}): PreflightSufficiency {
  if (args.format === undefined || args.servingEngines.length === 0) {
    return "unsupported_format";
  }
  if (args.servingEngines.every((serving) => !serving.available)) {
    return "engine_missing";
  }
  if (args.insufficientDisk) {
    return "insufficient_disk";
  }
  if (
    args.estimate === undefined ||
    args.vramBytes === undefined ||
    args.freeRamBytes === undefined
  ) {
    return "unknown";
  }
  if (args.estimate <= args.vramBytes) {
    return "fits_gpu";
  }
  // Hipfire does not promise KV offload, and unified memory is not a second pool.
  if (args.format === "hipfire") return "insufficient_memory";
  if (args.estimate <= args.vramBytes + args.freeRamBytes) {
    return "fits_with_offload";
  }
  return "insufficient_memory";
}

/**
 * Bounded, human-readable evidence for the verdict: the facts the arithmetic used, each naming its
 * source, capped at the wire limits (16 entries, 256 characters each) with no invented precision.
 */
function preflightEvidence(evidenceInput: EvidenceInput): string[] {
  const evidence: string[] = [];
  evidence.push(
    evidenceInput.format === undefined ? "format:unknown" : `format:${evidenceInput.format}`,
  );

  for (const serving of evidenceInput.servingEngines) {
    let availability = "available";
    if (!serving.available) {
      availability = serving.reason ?? "not-installed";
    }
    evidence.push(`serving-engine:${serving.engine}:${availability}`);
  }
  if (evidenceInput.servingEngines.length === 0) {
    evidence.push("no-engine-serves-format");
  }

  if (evidenceInput.importHint !== undefined) {
    evidence.push(
      `local-import:${evidenceInput.importHint.sourceEngine}:added-bytes:${evidenceInput.importHint.addedBytes}`,
    );
    if (evidenceInput.importHint.crossFilesystem) {
      evidence.push("import-cross-filesystem-copy");
    }
  } else if (evidenceInput.storageBytes !== undefined) {
    evidence.push(`storage-bytes:${evidenceInput.storageBytes}`);
  } else {
    evidence.push("storage:unknown");
  }

  if (evidenceInput.weightsBytes === undefined) {
    evidence.push("footprint:unknown");
  } else if (!evidenceInput.footprintKnown) {
    evidence.push("weights-only-lower-bound");
  } else {
    evidence.push("footprint-estimate-with-overhead");
  }

  if (evidenceInput.kvBytes !== undefined) {
    evidence.push(`kv-cache-bytes:${evidenceInput.kvBytes}`);
    if (evidenceInput.kvCacheDtype !== undefined) {
      evidence.push(`kv-cache-dtype:${evidenceInput.kvCacheDtype}`);
    }
  }

  if (!evidenceInput.hardwareKnown) {
    evidence.push("unknown-hardware");
  }
  if (evidenceInput.insufficientDisk) {
    evidence.push("insufficient-disk-for-storage");
  }
  if (evidenceInput.spillBytes !== undefined) {
    evidence.push(`spill-to-ram-bytes:${evidenceInput.spillBytes}`);
  }

  const beyondTrained =
    evidenceInput.contextLength !== undefined &&
    evidenceInput.trainedMaxContext !== undefined &&
    evidenceInput.contextLength > evidenceInput.trainedMaxContext;
  if (beyondTrained) {
    evidence.push(
      evidenceInput.experimentalContext === true
        ? "context-beyond-trained-experimental"
        : "beyond-trained-context-requires-experimental",
    );
  }

  return evidence.slice(0, 16).map((entry) => entry.slice(0, 256));
}
