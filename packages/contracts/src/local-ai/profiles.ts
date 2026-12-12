import { z } from "zod";

/*
 * Local-AI tuning profiles shared by the server, the Worker and the web (local-ai-engines change).
 *
 * A profile is user-owned desired configuration validated here at save time and again on the
 * Worker before it is applied on the next engine (re)start. Quantization is deliberately not a
 * profile knob: it changes the bytes on disk, so it is part of the pulled reference instead.
 * Secret values never appear in a profile; the custom-image adapter carries env var *names* only.
 */

// ---------------------------------------------------------------------------------------------
// Engines and capabilities
// ---------------------------------------------------------------------------------------------

/** The local inference engines a Worker can manage. */
export const LOCAL_AI_ENGINES = [
  "docker-model-runner",
  "vllm-docker",
  "ollama",
  "hipfire",
  "custom-image",
] as const;
export const localAiEngineSchema = z.enum(LOCAL_AI_ENGINES);
export type LocalAiEngine = z.infer<typeof localAiEngineSchema>;

/**
 * What a managed model can serve. Only kinds the Gateway can route today (chat) may become Gateway
 * models; the rest are catalogued and reported, never coerced into the chat-completions shape.
 */
export const LOCAL_AI_CAPABILITIES = [
  "chat",
  "embeddings",
  "image-generation",
  "ocr",
  "video",
] as const;
export const localAiCapabilitySchema = z.enum(LOCAL_AI_CAPABILITIES);
export type LocalAiCapability = z.infer<typeof localAiCapabilitySchema>;

// ---------------------------------------------------------------------------------------------
// Shared profile fields
// ---------------------------------------------------------------------------------------------

const boundedString = (max: number) => z.string().trim().min(1).max(max);

/** Residency policy for one model: manual (pinned) or on-demand with an optional idle TTL. */
export const localAiResidencySchema = z
  .object({
    mode: z.enum(["manual", "on_demand"]),
    idleTtlSeconds: z
      .number()
      .int()
      .min(0)
      .max(7 * 24 * 60 * 60)
      .optional(),
  })
  .strict();
export type LocalAiResidency = z.infer<typeof localAiResidencySchema>;

/** Per-engine resident budget: at most this many models (and optionally bytes) stay resident. */
export const localAiResidentBudgetSchema = z
  .object({
    maxModels: z.number().int().min(1).max(1024),
    maxBytes: z.number().int().nonnegative().optional(),
  })
  .strict();
export type LocalAiResidentBudget = z.infer<typeof localAiResidentBudgetSchema>;

/** Fields every engine profile may carry, validated again on the Worker before launch. */
function profileFields() {
  return {
    contextLength: z.number().int().min(1).max(10_000_000).optional(),
    storeRoot: boundedString(512).optional(),
    bindHost: boundedString(128).optional(),
    bindPort: z.number().int().min(1).max(65535).optional(),
    /** Explicit owner opt-in to bind beyond loopback; local engine APIs are usually unauthenticated. */
    nonLoopbackOptIn: z.literal(true).optional(),
    kvCacheDtype: boundedString(32).optional(),
    device: boundedString(128).optional(),
    residency: localAiResidencySchema.optional(),
    residentBudget: localAiResidentBudgetSchema.optional(),
  };
}

/** A custom engine image declaration, stored machine-locally; secret values never travel with it. */
export const customImageDeclarationSchema = z
  .object({
    /** Operator-chosen identifier for this declaration on the machine. */
    id: boundedString(128),
    /** Human display name (a preset's model reference); falls back to the id when absent. */
    label: boundedString(256).optional(),
    image: boundedString(256),
    argv: z.array(boundedString(256)).max(64),
    /** Loopback port the declared command publishes its endpoint on. */
    port: z.number().int().min(1).max(65535),
    /** Port inside the container the command listens on; defaults to the published port. */
    containerPort: z.number().int().min(1).max(65535).optional(),
    /** Extra `docker run` flags before the image (for example `--gpus=all`), one token each. */
    gpuFlags: z.array(boundedString(128)).max(16).optional(),
    /** Bind mounts (`host:container:mode`) added to the launch, in order. */
    mounts: z.array(boundedString(512)).max(16).optional(),
    healthPath: boundedString(256),
    /** Prometheus `/metrics`-style path for request-load gauges, when the image exposes them. */
    metricsPath: boundedString(256).optional(),
    capabilities: z.array(localAiCapabilitySchema).min(1).max(16),
    /** Environment variable names whose values the host supplies; values are never carried. */
    envNames: z.array(boundedString(128)).max(32).default([]),
    endpointKind: z.enum(["openai-compatible", "custom"]).default("custom"),
    /** Path appended to the published loopback URL (for example `/v1` for vLLM-shaped servers). */
    endpointPath: boundedString(128).optional(),
  })
  .strict();
export type CustomImageDeclaration = z.infer<typeof customImageDeclarationSchema>;

// ---------------------------------------------------------------------------------------------
// Per-engine tuning profiles
// ---------------------------------------------------------------------------------------------

/** User-owned tuning profile, discriminated by engine; validated at save and again on the Worker. */
export const localAiTuningProfileSchema = z.discriminatedUnion("engine", [
  z.object({ engine: z.literal("docker-model-runner"), ...profileFields() }).strict(),
  z
    .object({
      engine: z.literal("vllm-docker"),
      ...profileFields(),
      image: boundedString(256).optional(),
      gpuFlags: z.array(boundedString(128)).max(16).optional(),
      /** Extra launch arguments appended after the managed flags (one token each, for example `--trust-remote-code`). */
      extraArgs: z.array(boundedString(256)).max(32).optional(),
      maxNumSeqs: z.number().int().min(1).max(4096).optional(),
      /** GPUs the model spreads across under tensor parallelism (`--tensor-parallel-size`); unset is single-GPU. */
      tensorParallelSize: z.number().int().min(1).max(256).optional(),
      /** GPUs the model spreads layers across under pipeline parallelism (`--pipeline-parallel-size`); unset is single-GPU. */
      pipelineParallelSize: z.number().int().min(1).max(256).optional(),
      /** Fraction of each selected GPU's memory the engine may use (`--gpu-memory-utilization`, 0–1); unset is the engine default. */
      gpuMemoryUtilization: z.number().min(0.01).max(1).optional(),
      /**
       * Allow the repository's own custom modeling code to execute (`--trust-remote-code`).
       * Unset/false never passes the flag; enabling it is a deliberate per-model (or
       * engine-default) owner choice, confirmed in the load dialog.
       */
      trustRemoteCode: z.boolean().optional(),
      /**
       * Exact KV cache size in bytes (`--kv-cache-memory-bytes`); when set it overrides
       * `gpuMemoryUtilization` and automatic sizing entirely. Unset is automatic sizing.
       */
      kvCacheMemoryBytes: z.number().int().min(1).max(1_099_511_627_776).optional(),
      /**
       * Disable vLLM's extensible KV cache (`--no-enable-extensible-kv-cache`), sizing KV the
       * classic way from what the budget leaves after the weights. Unset reads as the Radium
       * default (disabled, so the fit meter's budget arithmetic holds and tight GPUs are not
       * refused zero blocks by the extensible margin); explicit `false` keeps the engine's
       * growable cache.
       */
      disableExtensibleKvCache: z.boolean().optional(),
      /**
       * Skip compilation and CUDA-graph capture (`--enforce-eager`). Unset/false is the engine
       * default (compiled graphs on); turn it on for models whose capture misbehaves.
       */
      enforceEager: z.boolean().optional(),
      /**
       * vLLM reasoning parser name (`--reasoning-parser <name>`), splitting the model's
       * thinking from its final answer into separate response fields. Unset passes no flag
       * (the engine default: thinking stays inline in the answer text). Deliberately a name
       * token rather than a closed enum — floating engine images add parser names.
       */
      reasoningParser: boundedString(64)
        .regex(
          /^[a-z0-9_]+$/,
          "Reasoning parser names use lowercase letters, digits, and underscores.",
        )
        .optional(),
      /**
       * vLLM tool-call parser name (`--tool-call-parser <name>` with auto tool choice), so
       * the engine returns structured tool calls instead of tool markup as answer text.
       * Unset passes neither flag. Same free name-token shape as `reasoningParser`.
       */
      toolCallParser: boundedString(64)
        .regex(
          /^[a-z0-9_]+$/,
          "Tool call parser names use lowercase letters, digits, and underscores.",
        )
        .optional(),
    })
    .strict(),
  z
    .object({
      engine: z.literal("ollama"),
      ...profileFields(),
      keepAlive: boundedString(32).optional(),
      /**
       * How Ollama runs on this machine: the host binary/service (default, today) or a
       * Radium-managed Docker container from the official image. Unset is binary.
       */
      runMode: z.enum(["binary", "docker"]).optional(),
      /** Docker image for Docker mode; unset resolves the official image for the GPU vendor. */
      image: boundedString(256).optional(),
    })
    .strict(),
  z
    .object({
      engine: z.literal("hipfire"),
      ...profileFields(),
      /** How Hipfire runs: the host binary and its owned daemon (default) or a Radium-managed Docker container. */
      runMode: z.enum(["binary", "docker"]).optional(),
      /** Docker image for Docker mode; unset is the published Hipfire image. */
      image: boundedString(256).optional(),
      /**
       * Hipfire's own idle-unload timeout in seconds (`--idle-timeout` on the owned daemon /
       * the Radium container's serve command): the daemon unloads its model after this long
       * idle while staying up to reload on the next request. `0` disables it (never unload);
       * unset passes no flag and Hipfire's own configuration governs (300s unconfigured).
       */
      idleTimeoutSeconds: z.number().int().min(0).max(86_400).optional(),
    })
    .strict(),
  z
    .object({
      engine: z.literal("custom-image"),
      ...profileFields(),
      declaration: customImageDeclarationSchema,
    })
    .strict(),
]);
export type LocalAiTuningProfile = z.infer<typeof localAiTuningProfileSchema>;

/** Whether `host` names the local machine only (loopback, wildcard-to-loopback, or empty). */
export function isLoopbackHost(host: string | undefined): boolean {
  if (host === undefined) return true;
  const value = host.trim().toLowerCase();
  return (
    value === "" ||
    value === "localhost" ||
    value === "127.0.0.1" ||
    value === "::1" ||
    value === "[::1]" ||
    value.startsWith("127.")
  );
}

/**
 * Cross-field profile rules zod cannot express: a non-loopback bind requires the explicit opt-in.
 * Returns the offending field name (as the save refusal must name it), or `null` when valid.
 */
export function localAiProfileFieldError(profile: LocalAiTuningProfile): string | null {
  if (!isLoopbackHost(profile.bindHost) && profile.nonLoopbackOptIn !== true) {
    return "bindHost";
  }
  if (profile.residency?.mode === "manual" && profile.residency.idleTtlSeconds !== undefined) {
    return "residency.idleTtlSeconds";
  }
  return null;
}
