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
  KvEvidence,
  ResolvedReference,
  ResolvedVariant,
  UnavailableReason,
} from "./types.js";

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

/**
 * KV-cache bytes per token: layers × KV heads × head dimension × 2 (K and V) × dtype bytes.
 * Documented element sizes count exactly: the `fp8` family one byte, Hipfire's 8-bit KV
 * modes (`q8`/`q8_0`/`int8`, Q8_0 groups of 32 = 34 bytes) 34/32 bytes, Hipfire's packed-bit
 * axes (`fwhtN`/`asymN`/`turboN`/`lloydN`) N/8 bytes, and `f32` four bytes. Split layouts
 * (a reported `K=… V=…` pair, or a packed-bit preset seeding one) average their two axes
 * — see {@link kvDtypeMultiplier}. `float16`/`bfloat16`/`auto`, an omitted dtype, and any
 * unrecognized name count the conservative two bytes.
 */
export function kvBytesPerToken(kv: KvEvidence, kvCacheDtype?: string): number {
  return kvCacheBytes(kv, 1, kvCacheDtype);
}

/** KV-cache bytes for a token count, rounded up to whole bytes. */
export function kvCacheBytes(kv: KvEvidence, tokens: number, kvCacheDtype?: string): number {
  if (!(tokens > 0)) {
    return 0;
  }
  const rawBytesPerToken = kv.layers * kv.kvHeads * kv.headDim * 2;
  return Math.ceil(tokens * rawBytesPerToken * kvDtypeMultiplier(kvCacheDtype));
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

  const kvBytes =
    input.resolution.kv !== undefined && input.contextLength !== undefined
      ? kvCacheBytes(input.resolution.kv, input.contextLength, input.kvCacheDtype)
      : undefined;
  const footprint = footprintBand(weightsBytes, kvBytes);

  const storageBytes = input.importHint !== undefined ? input.importHint.addedBytes : weightsBytes;
  const diskFreeBytes = input.diskFreeBytes ?? input.hardware?.diskFreeBytes;
  const insufficientDisk =
    diskFreeBytes !== undefined && storageBytes !== undefined && storageBytes > diskFreeBytes;

  const memory = memoryFit(input.hardware, footprint);
  const { vramBytes, freeRamBytes, known: hardwareKnown, spillBytes } = memory;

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
    kvBytes,
    kvCacheDtype: input.kvCacheDtype,
    hardwareKnown,
    insufficientDisk,
    spillBytes,
    contextLength: input.contextLength,
    trainedMaxContext: input.resolution.trainedMaxContext,
    experimentalContext: input.experimentalContext,
  });

  return {
    reference: input.resolution.reference,
    variantId: input.variant?.id,
    contextLength: input.contextLength,
    experimentalContext: input.experimentalContext,
    storeRoot: input.storeRoot,
    servingEngines,
    storageBytes,
    footprintMinBytes: footprint.minBytes,
    footprintMaxBytes: footprint.maxBytes,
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

/**
 * Bytes per KV element by single-axis layout name. Hipfire's packed-bit axes (`fwhtN`
 * and the `asymN`/`turboN`/`lloydN` spellings of the same layouts) store N packed bits
 * per element — the band's overhead multiplier covers their per-head/token scales.
 * Q8_0 stores a group of 32 elements in 34 bytes (data plus scale).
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
 * Bytes per KV element for a reported or saved cache dtype. A split layout (`k+v`, the
 * adapter's normalization of a daemon-reported `K=… V=…` pair) averages its two axes.
 * A bare packed-bit preset (`fwhtN`/`asymN`/`turboN`) seeds a split pair — packed K
 * beside Q8 V, as Hipfire's own load log reports (`K FWHT-2b 68B + V Q8 272B = 340
 * B/head`) — so it averages against Q8 instead of sizing the whole cache at the K
 * axis alone. Whole-cache modes size at their axis size; anything unrecognized takes
 * the conservative two bytes.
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

/**
 * The footprint band: weights plus the KV term at the chosen context, widened by the overhead
 * multiplier and fixed overhead when KV evidence sizes it; the bare weights as a labelled lower
 * bound when it does not; wholly unknown when the weights are unknown.
 */
function footprintBand(
  weightsBytes: number | undefined,
  kvBytes: number | undefined,
): FootprintBand {
  if (weightsBytes === undefined) {
    return { known: false };
  }
  if (kvBytes === undefined) {
    return { minBytes: weightsBytes, maxBytes: null, known: false };
  }
  const minBytes = weightsBytes + kvBytes;
  return {
    minBytes,
    maxBytes: Math.ceil(minBytes * PREFLIGHT_OVERHEAD_MULTIPLIER) + PREFLIGHT_FIXED_OVERHEAD_BYTES,
    known: true,
  };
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
