import { CAPSULE_BYTES, SIGNATURE_BYTES } from "radium-crypto";
import { z } from "zod";

import { boxField, userIdSchema } from "../e2ee/keys";
import { bytesField, keyIdSchema } from "../e2ee/account";
import { workerIdSchema } from "../worker/chat-tools";
import {
  customImageDeclarationSchema,
  localAiCapabilitySchema,
  localAiEngineSchema,
  localAiTuningProfileSchema,
} from "./profiles";

export { LOCAL_AI_CAPABILITIES, LOCAL_AI_ENGINES } from "./profiles";
export type { LocalAiCapability, LocalAiEngine } from "./profiles";

/*
 * Local-AI contract shared by the server, the Worker and the web (local-ai-engines change).
 *
 * The Worker reports bounded observed engine/model state and executes owner-signed, sealed
 * management commands through its own machine procedures — never as sealed chat tasks. Failures
 * carry fixed codes, plus at most a bounded, redacted excerpt of the engine's own output:
 * never prompts, completions, secrets, or full command lines. The standalone
 * `packages/local-ai` package deliberately does not import this
 * module; the Worker integration layer translates between its engine interface and these shapes.
 */

// ---------------------------------------------------------------------------------------------
// Bounds and timing
// ---------------------------------------------------------------------------------------------

/** Engines one report may name. */
export const LOCAL_AI_MAX_ENGINES = 32;
/** Models one report may carry. */
export const LOCAL_AI_MAX_MODELS = 512;
/** In-flight operations one report may carry. */
export const LOCAL_AI_MAX_OPERATIONS = 64;
/** Automatic residency actions one report may carry. */
export const LOCAL_AI_MAX_ACTIONS = 64;
/** Resolution results one report may carry. */
export const LOCAL_AI_MAX_RESOLUTIONS = 16;
/** Preflight verdicts one report may carry. */
export const LOCAL_AI_MAX_PREFLIGHTS = 16;
/** Variants one resolution may offer. */
export const LOCAL_AI_MAX_VARIANTS = 128;
/** Largest sealed command box (a custom-image declaration is the biggest payload). */
export const LOCAL_AI_SEALED_COMMAND_BYTES = 64 * 1024;
/** Finished command rows are pruned this long after they finish. */
export const LOCAL_AI_COMMAND_RETENTION_MS = 24 * 60 * 60_000;
/** Commands a Worker never claimed expire after this long. */
export const LOCAL_AI_COMMAND_EXPIRY_MS = 7 * 24 * 60 * 60_000;

// ---------------------------------------------------------------------------------------------
// Fixed codes and states
// ---------------------------------------------------------------------------------------------

/** Why an engine is unavailable on this machine; one unavailable engine never affects the others. */
export const LOCAL_AI_UNAVAILABLE_REASONS = [
  "not-installed",
  "binary-missing",
  "docker-unavailable",
  "docker-permission-denied",
  "docker-stopped",
  "docker-unresponsive",
  "service-unreachable",
  "non-loopback-refused",
  "engine-error",
] as const;
export const localAiUnavailableReasonSchema = z.enum(LOCAL_AI_UNAVAILABLE_REASONS);
export type LocalAiUnavailableReason = z.infer<typeof localAiUnavailableReasonSchema>;

/** Fixed codes a Worker may report instead of free text, so no plaintext reason reaches the server. */
export const LOCAL_AI_ERROR_CODES = [
  "LOCAL_AI_UNSIGNED",
  "LOCAL_AI_FORBIDDEN",
  "LOCAL_AI_EXPIRED",
  "LOCAL_AI_REPLAYED",
  "LOCAL_AI_FAILED",
  "LOCAL_AI_ENGINE_UNAVAILABLE",
  "LOCAL_AI_UNSUPPORTED",
  "LOCAL_AI_VARIANT_MISSING",
  "LOCAL_AI_DOWNLOAD_FAILED",
  "LOCAL_AI_DISK_FULL",
  "LOCAL_AI_GATED",
  "LOCAL_AI_SUDO_REQUIRED",
] as const;
export const localAiErrorCodeSchema = z.enum(LOCAL_AI_ERROR_CODES);
export type LocalAiErrorCode = z.infer<typeof localAiErrorCodeSchema>;

/** Lines one failure's engine-output excerpt may carry; the Worker bounds to the same cap. */
export const LOCAL_AI_MAX_ERROR_DETAIL_LINES = 48;
/** Characters one excerpt line may carry; the Worker bounds to the same cap. */
export const LOCAL_AI_ERROR_DETAIL_MAX_LINE_CHARS = 512;

/**
 * A bounded excerpt of the engine's own output for one failure, beside its fixed code: the
 * lines the engine itself printed (HTTP error body, Docker CLI output, container logs),
 * redacted for token-shaped secrets on the Worker. Never carries constructed command lines,
 * environment values, passwords, prompts, or completions.
 */
export const localAiErrorDetailSchema = z
  .array(z.string().max(LOCAL_AI_ERROR_DETAIL_MAX_LINE_CHARS))
  .max(LOCAL_AI_MAX_ERROR_DETAIL_LINES);
export type LocalAiErrorDetail = z.infer<typeof localAiErrorDetailSchema>;

/** How an engine exposes leaving memory/VRAM without deleting the model. */
export const LOCAL_AI_UNLOAD_SUPPORTS = ["native", "stop-mapped", "unsupported"] as const;
export const localAiUnloadSupportSchema = z.enum(LOCAL_AI_UNLOAD_SUPPORTS);
export type LocalAiUnloadSupport = z.infer<typeof localAiUnloadSupportSchema>;

/** Observed model lifecycle state as reported by the Worker. */
export const LOCAL_AI_MODEL_STATES = [
  "pulling",
  "loaded",
  "unloaded",
  "starting",
  "stopping",
  "stopped",
  "removing",
  "failed",
  "unknown",
] as const;
export const localAiModelStateSchema = z.enum(LOCAL_AI_MODEL_STATES);
export type LocalAiModelState = z.infer<typeof localAiModelStateSchema>;

/** Whether a reported endpoint speaks the OpenAI-compatible API shape or its own. */
export const LOCAL_AI_ENDPOINT_KINDS = ["openai-compatible", "custom"] as const;
export const localAiEndpointKindSchema = z.enum(LOCAL_AI_ENDPOINT_KINDS);
export type LocalAiEndpointKind = z.infer<typeof localAiEndpointKindSchema>;

/** A serving endpoint as the Worker host observes it (reachable from the Gateway only by owner choice). */
export const localAiEndpointSchema = z
  .object({
    url: z.string().trim().min(1).max(256),
    kind: localAiEndpointKindSchema,
    /** The id the engine itself reports for the model, used verbatim when registering a provider. */
    upstreamModelId: z.string().trim().min(1).max(256).optional(),
    /** The profile's effective served context for this offer, never the model's trained maximum. */
    contextLength: z.number().int().min(1).max(10_000_000).optional(),
  })
  .strict();
export type LocalAiEndpoint = z.infer<typeof localAiEndpointSchema>;

// ---------------------------------------------------------------------------------------------
// Commands (sealed payloads, mirrored on the ACP command machinery)
// ---------------------------------------------------------------------------------------------

const referenceSchema = z.string().trim().min(1).max(512);
const modelIdSchema = z.string().trim().min(1).max(256);
const storeRootSchema = z.string().trim().min(1).max(512);

/**
 * Command payloads by kind, as sealed inside a signed command. `resolve` and `preflight` run
 * entirely on the Worker against the reference's own host; their bounded results return in the
 * Worker's report, never through a held-open request.
 */
export const localAiCommandPayloadSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("pull"),
      engine: localAiEngineSchema,
      reference: referenceSchema,
      variant: z.string().trim().min(1).max(256).optional(),
      contextLength: z.number().int().min(1).max(10_000_000).optional(),
      experimentalContext: z.literal(true).optional(),
      storeRoot: storeRootSchema.optional(),
    })
    .strict(),
  z
    .object({ kind: z.literal("load"), engine: localAiEngineSchema, modelId: modelIdSchema })
    .strict(),
  z
    .object({ kind: z.literal("unload"), engine: localAiEngineSchema, modelId: modelIdSchema })
    .strict(),
  z
    .object({ kind: z.literal("remove"), engine: localAiEngineSchema, modelId: modelIdSchema })
    .strict(),
  z
    .object({
      kind: z.literal("start"),
      engine: localAiEngineSchema,
      modelId: modelIdSchema.optional(),
      dockerAction: z.enum(["start", "restart"]).optional(),
    })
    .strict()
    .refine((command) =>
      command.dockerAction === undefined
        ? command.modelId !== undefined
        : command.modelId === undefined &&
          (command.engine === "hipfire" || command.engine === "ollama"),
    ),
  z
    .object({ kind: z.literal("stop"), engine: localAiEngineSchema, modelId: modelIdSchema })
    .strict(),
  z
    .object({
      kind: z.literal("retune"),
      profile: localAiTuningProfileSchema,
      modelId: modelIdSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("configure"),
      engine: localAiEngineSchema,
      storeRoot: storeRootSchema.optional(),
      declaration: customImageDeclarationSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("relocate"),
      engine: localAiEngineSchema,
      modelId: modelIdSchema.optional(),
      toRoot: storeRootSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("install"),
      engine: localAiEngineSchema,
      /** Docker image to pull for Docker-backed engines; defaults to the profile/preset/default image. */
      image: z.string().trim().min(1).max(256).optional(),
      /**
       * Run mode chosen in the install pop-up (Ollama/Hipfire): `docker` pulls the engine
       * image instead of the binary install. Wins over the stored profile for this install;
       * the pop-up also saves it as the profile defaults when the owner changes it.
       */
      runMode: z.enum(["binary", "docker"]).optional(),
      /** Custom-image declaration (preset) id whose image should be pulled. */
      modelId: modelIdSchema.optional(),
      /**
       * One-time sudo password for this install's privileged steps: inside the sealed payload,
       * used by the Worker for this one command only, never stored anywhere (erased on claim),
       * never logged or reported. When absent, the Worker may use its stored credential instead.
       */
      sudoPassword: z.string().min(1).max(256).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("uninstall"),
      engine: localAiEngineSchema,
      /** Docker image to remove for Docker-backed engines; defaults to the profile/preset/default image. */
      image: z.string().trim().min(1).max(256).optional(),
      /**
       * Custom-image declaration (preset) id to uninstall: its container and image are removed,
       * and a preset's cached weights with them (see the local-ai-engines change).
       */
      modelId: modelIdSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("set-sudo-credential"),
      /**
       * Sudo password to store in this Worker's own machine-local credential storage (the same
       * store that holds its identity key): inside the sealed payload like every command, erased
       * on claim, never held in plaintext by the server, never logged or reported. Local AI later
       * uses it only for its own privileged installs and Docker access on that machine.
       */
      sudoPassword: z.string().min(1).max(256),
    })
    .strict(),
  z
    .object({
      kind: z.literal("clear-sudo-credential"),
      /** Removes the stored sudo credential from this Worker's machine-local credential storage. */
    })
    .strict(),
  /**
   * Ask the Worker to re-scan now: re-detect engines, re-list models/hardware, and send a fresh
   * report (the report that follows every command). Takes no engine action and mutates nothing.
   */
  z.object({ kind: z.literal("refresh") }).strict(),
  z.object({ kind: z.literal("resolve"), reference: referenceSchema }).strict(),
  z
    .object({
      kind: z.literal("preflight"),
      reference: referenceSchema,
      variant: z.string().trim().min(1).max(256).optional(),
      contextLength: z.number().int().min(1).max(10_000_000).optional(),
      experimentalContext: z.literal(true).optional(),
      storeRoot: storeRootSchema.optional(),
    })
    .strict(),
]);
export type LocalAiCommandPayload = z.infer<typeof localAiCommandPayloadSchema>;

/** Command kinds as stored on the row, which outlives its erased payload. */
export const LOCAL_AI_COMMAND_KINDS = [
  "pull",
  "load",
  "unload",
  "remove",
  "start",
  "stop",
  "retune",
  "configure",
  "relocate",
  "install",
  "uninstall",
  "set-sudo-credential",
  "clear-sudo-credential",
  "refresh",
  "resolve",
  "preflight",
] as const satisfies readonly LocalAiCommandPayload["kind"][];
export const localAiCommandKindSchema = z.enum(LOCAL_AI_COMMAND_KINDS);
export type LocalAiCommandKind = z.infer<typeof localAiCommandKindSchema>;

/** Command lifecycle: the sealed payload is erased on claim; finished rows are pruned. */
export const LOCAL_AI_COMMAND_STATUSES = ["pending", "claimed", "done", "failed"] as const;
export const localAiCommandStatusSchema = z.enum(LOCAL_AI_COMMAND_STATUSES);
export type LocalAiCommandStatus = z.infer<typeof localAiCommandStatusSchema>;

/** Bounded opaque identifier (client ids), as {@link validLocalAiToken} accepts it. */
export function validLocalAiToken(value: string, maxLength = 256): boolean {
  return value.length > 0 && value.length <= maxLength && !value.includes("\0");
}

export function localAiTokenSchema(maxLength = 256) {
  return z.string().refine((value) => validLocalAiToken(value, maxLength), "Invalid identifier.");
}

/**
 * A browser command. `payload` is a box sealed to the Worker's encryption key (AAD
 * `local_ai_commands`/""/clientId/`payload`, `content` padding) holding the UTF-8 JSON
 * `{ v: 1, issuedAt, command: LocalAiCommandPayload }`; `signature` is the workspace owner's
 * identity signature over `localAiCommandStatement`. The server checks only that the signer is the
 * workspace owner; the Worker verifies before any engine action.
 */
export const localAiSignedCommandSchema = z.object({
  clientId: localAiTokenSchema(128),
  payload: z.string(),
  signature: z.string(),
  signerKeyId: keyIdSchema,
});
export type LocalAiSignedCommand = z.infer<typeof localAiSignedCommandSchema>;

/** {@link localAiSignedCommandSchema} as procedures parse it. */
export const localAiSignedCommandInputSchema = localAiSignedCommandSchema.extend({
  payload: boxField(LOCAL_AI_SEALED_COMMAND_BYTES).refine(
    (bytes) => bytes.byteLength > CAPSULE_BYTES,
    "Sealed command too short.",
  ),
  signature: bytesField(SIGNATURE_BYTES),
  signerKeyId: keyIdSchema,
});
export type LocalAiSignedCommandInput = z.output<typeof localAiSignedCommandInputSchema>;

// ---------------------------------------------------------------------------------------------
// Reference resolution and preflight verdicts
// ---------------------------------------------------------------------------------------------

/** Content digest: a lowercase hex sha256. Name or tag matches never imply identity. */
export const LOCAL_AI_DIGEST_PATTERN = /^[a-f0-9]{64}$/;
export const localAiDigestSchema = z.string().regex(LOCAL_AI_DIGEST_PATTERN);

/** One downloadable/pullable variant of a resolved reference, with its byte size when known. */
export const localAiVariantSchema = z
  .object({
    id: z.string().trim().min(1).max(256),
    label: z.string().trim().min(1).max(256).optional(),
    format: z.string().trim().min(1).max(64).optional(),
    sizeBytes: z.number().int().nonnegative().optional(),
    digest: localAiDigestSchema.optional(),
  })
  .strict();
export type LocalAiVariant = z.infer<typeof localAiVariantSchema>;

/** KV-cache sizing evidence extracted from model config/GGUF metadata, when available. */
export const localAiKvEvidenceSchema = z
  .object({
    layers: z.number().int().min(1).max(100_000),
    kvHeads: z.number().int().min(1).max(100_000),
    headDim: z.number().int().min(1).max(100_000),
  })
  .strict();
export type LocalAiKvEvidence = z.infer<typeof localAiKvEvidenceSchema>;

/**
 * A resolved model reference. Resolution downloads no weights: it reports the repository,
 * revision, candidate files/variants with sizes, format/architecture evidence, gated status, and
 * the trained maximum context when the metadata provides one.
 */
export const localAiResolutionSchema = z
  .object({
    clientId: localAiTokenSchema(128).optional(),
    reference: referenceSchema,
    source: z.enum(["huggingface", "engine-tag", "url", "custom"]),
    repo: z.string().trim().min(1).max(256).optional(),
    revision: z.string().trim().min(1).max(256).optional(),
    file: z.string().trim().min(1).max(512).optional(),
    format: z.string().trim().min(1).max(64).optional(),
    architecture: z.string().trim().min(1).max(128).optional(),
    gated: z.enum(["public", "gated", "private", "unknown"]),
    /** Machine-local credential this resolution needs (an env var name), never a value. */
    authRequired: z.string().trim().min(1).max(128).optional(),
    trainedMaxContext: z.number().int().min(1).max(10_000_000).optional(),
    kv: localAiKvEvidenceSchema.optional(),
    variants: z.array(localAiVariantSchema).max(LOCAL_AI_MAX_VARIANTS),
    errorCode: localAiErrorCodeSchema.optional(),
  })
  .strict();
export type LocalAiResolution = z.infer<typeof localAiResolutionSchema>;

/** Preflight sufficiency, labelled with unknowns rather than false precision. */
export const LOCAL_AI_SUFFICIENCIES = [
  "fits_gpu",
  "fits_with_offload",
  "insufficient_memory",
  "insufficient_disk",
  "engine_missing",
  "unsupported_format",
  "unknown",
] as const;
export const localAiSufficiencySchema = z.enum(LOCAL_AI_SUFFICIENCIES);
export type LocalAiSufficiency = z.infer<typeof localAiSufficiencySchema>;

/** Advisory preflight verdict computed on the Worker before any byte downloads. */
export const localAiPreflightSchema = z
  .object({
    clientId: localAiTokenSchema(128).optional(),
    reference: referenceSchema,
    variantId: z.string().trim().min(1).max(256).optional(),
    contextLength: z.number().int().min(1).max(10_000_000).optional(),
    experimentalContext: z.boolean().optional(),
    storeRoot: storeRootSchema.optional(),
    /** Engines that can serve this format, including ones that would need installing. */
    servingEngines: z
      .array(
        z
          .object({
            engine: localAiEngineSchema,
            available: z.boolean(),
            reason: localAiUnavailableReasonSchema.optional(),
          })
          .strict(),
      )
      .max(LOCAL_AI_MAX_ENGINES),
    storageBytes: z.number().int().nonnegative().optional(),
    footprintMinBytes: z.number().int().nonnegative().optional(),
    footprintMaxBytes: z.number().int().nonnegative().nullable().optional(),
    /** False when the footprint is a weights-only lower bound (unknown-range). */
    footprintKnown: z.boolean(),
    vramBytes: z.number().int().nonnegative().optional(),
    freeRamBytes: z.number().int().nonnegative().optional(),
    spillBytes: z.number().int().nonnegative().optional(),
    diskFreeBytes: z.number().int().nonnegative().optional(),
    sufficiency: localAiSufficiencySchema,
    /** False when no machine-metrics snapshot was available; pulls are never blocked by that. */
    hardwareKnown: z.boolean(),
    import: z
      .object({
        sourceEngine: localAiEngineSchema,
        digest: localAiDigestSchema,
        addedBytes: z.number().int().nonnegative(),
        crossFilesystem: z.boolean(),
      })
      .strict()
      .optional(),
    evidence: z.array(z.string().trim().min(1).max(256)).max(16),
    errorCode: localAiErrorCodeSchema.optional(),
  })
  .strict();
export type LocalAiPreflight = z.infer<typeof localAiPreflightSchema>;

// ---------------------------------------------------------------------------------------------
// Bounded machine reports
// ---------------------------------------------------------------------------------------------

/** One detected engine's observed availability, version, store, and resident budget use. */
export const localAiEngineReportSchema = z
  .object({
    engine: localAiEngineSchema,
    available: z.boolean(),
    version: z.string().trim().min(1).max(64).optional(),
    reason: localAiUnavailableReasonSchema.optional(),
    storeRoot: storeRootSchema.optional(),
    storeBytes: z.number().int().nonnegative().optional(),
    unloadSupport: localAiUnloadSupportSchema.optional(),
    endpoint: localAiEndpointSchema.optional(),
    /** Models currently resident, for budget/eviction visibility. */
    residentCount: z.number().int().nonnegative().optional(),
    /** Formats this backend can serve (its capability matrix: `gguf`, `safetensors-awq`, …), so the surface can name per-model usability honestly. */
    formats: z.array(z.string().trim().min(1).max(64)).max(16).optional(),
  })
  .strict();
export type LocalAiEngineReport = z.infer<typeof localAiEngineReportSchema>;

/** One managed model as the engine observes it on this machine. */
export const localAiModelReportSchema = z
  .object({
    engine: localAiEngineSchema,
    modelId: modelIdSchema,
    name: z.string().trim().min(1).max(256).optional(),
    digest: localAiDigestSchema.optional(),
    sizeBytes: z.number().int().nonnegative().optional(),
    /** Engine-measured non-KV footprint (weights plus runtime) from the last start on this Worker, when the engine reports it; sizes later fits at the real total. */
    measuredFootprintBytes: z.number().int().nonnegative().optional(),
    hipfireFit: z
      .object({
        baseBytes: z.number().int().positive(),
        bytesPerToken: z.number().int().positive(),
        kvMode: z.string().trim().min(1).max(32),
        contextLength: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
    format: z.string().trim().min(1).max(64).optional(),
    architecture: z.string().trim().min(1).max(128).optional(),
    quantVariant: z.string().trim().min(1).max(128).optional(),
    capabilities: z.array(localAiCapabilitySchema).max(16),
    /** False when no engine metadata or operator declaration declares the capabilities. */
    capabilitiesKnown: z.boolean(),
    state: localAiModelStateSchema,
    contextLength: z.number().int().min(1).max(10_000_000).optional(),
    trainedMaxContext: z.number().int().min(1).max(10_000_000).optional(),
    /** KV-cache sizing evidence (from preset, pull resolution, or engine metadata) for footprint estimates. */
    kv: localAiKvEvidenceSchema.optional(),
    /** The KV cache mode/dtype the engine itself reports serving this model with (e.g. Hipfire `q8`), when it reports one; sizes the KV term of footprint estimates. */
    kvCacheDtype: z.string().trim().min(1).max(32).optional(),
    storeRoot: storeRootSchema.optional(),
    storePath: z.string().trim().min(1).max(512).optional(),
    endpoint: localAiEndpointSchema.optional(),
    /** The declaration that launches this model (custom-image engines), so its config round-trips. */
    declaration: customImageDeclarationSchema.optional(),
    /** Requests currently executing, only where the engine reports them (never estimated). */
    activeRequests: z.number().int().nonnegative().optional(),
    /** Requests queued behind capacity, only where the engine reports them (never estimated). */
    waitingRequests: z.number().int().nonnegative().optional(),
    /** Configured concurrent-request capacity where the serving profile set it. */
    maxConcurrent: z.number().int().min(1).max(1_000_000).optional(),
    lastUsedAt: z.number().int().nonnegative().optional(),
    errorCode: localAiErrorCodeSchema.optional(),
  })
  .strict();
export type LocalAiModelReport = z.infer<typeof localAiModelReportSchema>;

/** One long-running operation's observable progress (pulls and starts never block a request). */
export const localAiOperationReportSchema = z
  .object({
    clientId: localAiTokenSchema(128),
    kind: localAiCommandKindSchema,
    engine: localAiEngineSchema.optional(),
    modelId: modelIdSchema.optional(),
    state: z.enum(["pending", "running", "succeeded", "failed"]),
    progressPercent: z.number().min(0).max(100).optional(),
    errorCode: localAiErrorCodeSchema.optional(),
    /** The engine's bounded output excerpt for this failure, when it explained itself. */
    detail: localAiErrorDetailSchema.optional(),
  })
  .strict();
export type LocalAiOperationReport = z.infer<typeof localAiOperationReportSchema>;

/** One automatic residency action (load/unload/eviction) the Worker took on its own. */
export const localAiResidencyActionSchema = z
  .object({
    engine: localAiEngineSchema,
    modelId: modelIdSchema,
    action: z.enum(["loaded", "unloaded", "evicted"]),
    reason: z.enum(["idle-ttl", "budget", "on-demand"]).optional(),
    at: z.number().int().nonnegative(),
  })
  .strict();
export type LocalAiResidencyAction = z.infer<typeof localAiResidencyActionSchema>;

/**
 * The Worker's bounded latest-state report. Advisory like presence: it never authorizes anything,
 * and the server presents it with its `observedAt` time, marking it stale when the Worker is gone.
 */
/** GPUs one hardware report may enumerate. */
export const LOCAL_AI_MAX_GPU_DEVICES = 16;

/** One GPU as the host enumerates it: identity when the vendor probe names it, VRAM when measured. */
export const localAiGpuDeviceSchema = z
  .object({
    index: z.number().int().min(0).max(1024),
    name: z.string().trim().min(1).max(128).optional(),
    vendor: z.string().trim().min(1).max(64).optional(),
    vramTotalBytes: z.number().int().nonnegative().optional(),
    vramUsedBytes: z.number().int().nonnegative().optional(),
  })
  .strict();
export type LocalAiGpuDevice = z.infer<typeof localAiGpuDeviceSchema>;

/** Machine memory figures a report carries so footprint estimates can name this host's VRAM/RAM. */
export const localAiHardwareSchema = z
  .object({
    /** Total VRAM across usable GPUs, when a GPU snapshot was available. */
    vramBytes: z.number().int().nonnegative().optional(),
    /** Currently free RAM, when a memory snapshot was available. */
    freeRamBytes: z.number().int().nonnegative().optional(),
    totalRamBytes: z.number().int().nonnegative().optional(),
    diskFreeBytes: z.number().int().nonnegative().optional(),
    /** Per-GPU figures behind the aggregate, when the host enumerated devices; absent degrades to the aggregate. */
    devices: z.array(localAiGpuDeviceSchema).max(LOCAL_AI_MAX_GPU_DEVICES).optional(),
  })
  .strict();
export type LocalAiHardware = z.infer<typeof localAiHardwareSchema>;

/** Presets one report may offer as pull options. */
export const LOCAL_AI_MAX_PRESETS = 16;

/**
 * One built-in serving preset offered as a pull option. A preset is not a model: it names the
 * dedicated image and capabilities the pull flow offers, and the model appears in the catalogue
 * only once that image is on the machine.
 */
export const localAiPresetSchema = z
  .object({
    id: z.string().trim().min(1).max(128),
    label: z.string().trim().min(1).max(256).optional(),
    description: z.string().trim().min(1).max(512).optional(),
    image: z.string().trim().min(1).max(256),
    capabilities: z.array(localAiCapabilitySchema).max(16),
  })
  .strict();
export type LocalAiPreset = z.infer<typeof localAiPresetSchema>;

/** Catalogue entries one report may carry (a Hipfire registry runs to roughly a hundred tags). */
export const LOCAL_AI_MAX_CATALOGUE = 128;

/**
 * One pullable catalogue offering a Worker reports without downloading: its pull reference and
 * the facts the pull flow shows beside it. A catalogue entry is not a model — nothing is
 * installed until it is pulled, and `downloaded` only mirrors what this Worker already holds.
 */
export const localAiCatalogueEntrySchema = z
  .object({
    engine: localAiEngineSchema,
    /** The exact reference a pull queues with (a Hipfire registry tag, for example). */
    tag: z.string().trim().min(1).max(128),
    /** Engine-reported display/file name when it differs from the tag. */
    name: z.string().trim().min(1).max(256).optional(),
    sizeBytes: z.number().int().nonnegative().optional(),
    quantVariant: z.string().trim().min(1).max(64).optional(),
    description: z.string().trim().min(1).max(512).optional(),
    /** Declared minimum VRAM to serve it, when the engine reports one. */
    minVramBytes: z.number().int().nonnegative().optional(),
    /** Whether this Worker already holds the entry (the engine's own report). */
    downloaded: z.boolean().optional(),
  })
  .strict();
export type LocalAiCatalogueEntry = z.infer<typeof localAiCatalogueEntrySchema>;

export const localAiReportSchema = z
  .object({
    workerId: workerIdSchema,
    observedAt: z.number().int().nonnegative(),
    /** Built-in presets this Worker can pull from, offered in the pull flow — never listed as models until pulled. */
    presets: z.array(localAiPresetSchema).max(LOCAL_AI_MAX_PRESETS).optional(),
    /** Pullable catalogue offerings this Worker reports without downloading (a Hipfire registry). */
    catalogue: z.array(localAiCatalogueEntrySchema).max(LOCAL_AI_MAX_CATALOGUE).optional(),
    /** The machine's memory snapshot at report time; absent when no snapshot was available. */
    hardware: localAiHardwareSchema.optional(),
    /** Whether this Worker holds an owner-stored sudo credential locally; presence only, never a value. */
    sudoCredentialStored: z.boolean().optional(),
    engines: z.array(localAiEngineReportSchema).max(LOCAL_AI_MAX_ENGINES),
    models: z.array(localAiModelReportSchema).max(LOCAL_AI_MAX_MODELS),
    operations: z.array(localAiOperationReportSchema).max(LOCAL_AI_MAX_OPERATIONS),
    actions: z.array(localAiResidencyActionSchema).max(LOCAL_AI_MAX_ACTIONS),
    resolutions: z.array(localAiResolutionSchema).max(LOCAL_AI_MAX_RESOLUTIONS),
    preflights: z.array(localAiPreflightSchema).max(LOCAL_AI_MAX_PREFLIGHTS),
  })
  .strict();
export type LocalAiReport = z.infer<typeof localAiReportSchema>;

/** A stored report row as the owner reads it back, with honest staleness beside it. */
export const localAiStateSchema = z
  .object({
    report: localAiReportSchema,
    observedAt: z.number().int().nonnegative(),
    stale: z.boolean(),
  })
  .strict();
export type LocalAiState = z.infer<typeof localAiStateSchema>;

/** One command as the owner lists it (payloads never leave the claim response). */
export const localAiCommandSummarySchema = z
  .object({
    id: z.string(),
    clientId: z.string(),
    kind: localAiCommandKindSchema,
    engine: localAiEngineSchema.nullable(),
    status: localAiCommandStatusSchema,
    errorCode: localAiErrorCodeSchema.nullable(),
    /** The engine's bounded output excerpt stored with the terminal receipt, when captured. */
    detail: localAiErrorDetailSchema.nullable(),
    createdAt: z.number().int().nonnegative(),
    finishedAt: z.number().int().nonnegative().nullable(),
    byUserId: userIdSchema.nullable(),
  })
  .strict();
export type LocalAiCommandSummary = z.infer<typeof localAiCommandSummarySchema>;

/**
 * Valkey key the Gateway reads for the within-tier loaded preference (advisory only). The
 * one Radium Local AI provider passes its offer key (`localAiOfferKey`), so markers stay
 * per-engine-offer under the shared provider slug; other providers keep the plain key.
 */
export function localAiLoadedKey(
  workspaceId: string,
  providerSlug: string,
  modelSlug: string,
  offerKey?: string,
): string {
  const owner = offerKey ? `${providerSlug}~${offerKey}` : providerSlug;
  return `routing:${workspaceId}:local-loaded:${owner}/${modelSlug}`;
}

/** A loaded marker older than this is neutral (cold); stale reports never pin traffic. */
export const LOCAL_AI_LOADED_FRESH_MS = 5 * 60_000;
/** TTL for loaded markers written from Worker reports. */
export const LOCAL_AI_LOADED_TTL_MS = 5 * 60_000;
