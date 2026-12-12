/*
 * The harmonized local-engine interface (standalone: no server, platform, contracts, or gateway
 * imports — only platform-neutral inputs). Field names mirror the wire schemas in
 * `packages/contracts/src/local-ai/`; the Worker integration layer translates between the two.
 * Adapters never leak engine-native objects past this boundary and never install anything.
 */

/** The local inference engines a machine can host. */
export type EngineId =
  | "docker-model-runner"
  | "vllm-docker"
  | "ollama"
  | "hipfire"
  | "custom-image";

/** What a managed model can serve; only `chat` is routable by the Gateway today. */
export type CapabilityKind = "chat" | "embeddings" | "image-generation" | "ocr" | "video";

/** Why an engine is unavailable on this host. */
export type UnavailableReason =
  | "not-installed"
  | "binary-missing"
  | "docker-unavailable"
  | "docker-permission-denied"
  | "docker-stopped"
  | "docker-unresponsive"
  | "service-unreachable"
  | "non-loopback-refused"
  | "engine-error";

/** How an engine exposes leaving memory/VRAM without deleting the model. */
export type UnloadSupport = "native" | "stop-mapped" | "unsupported";

/** Observed model lifecycle state. */
export type ModelState =
  | "pulling"
  | "loaded"
  | "unloaded"
  | "starting"
  | "stopping"
  | "stopped"
  | "removing"
  | "failed"
  | "unknown";

/** Whether a reported endpoint speaks the OpenAI-compatible API shape or its own. */
export type EndpointKind = "openai-compatible" | "custom";

/** A serving endpoint as this host observes it. */
export interface EngineEndpoint {
  url: string;
  kind: EndpointKind;
  upstreamModelId?: string;
  /** The profile's effective served context for this offer, never the trained maximum. */
  contextLength?: number;
}

/** Detection result for one engine: available with version, or unavailable with a fixed reason. */
export interface EngineDetection {
  engine: EngineId;
  available: boolean;
  version?: string;
  reason?: UnavailableReason;
  storeRoot?: string;
  storeBytes?: number;
  unloadSupport?: UnloadSupport;
  endpoint?: EngineEndpoint;
  residentCount?: number;
  /** Formats this engine can serve (its capability matrix); the manager fills it from `capabilityMatrix()`. */
  formats?: string[];
}

/** One managed model as its engine observes it on this machine. */
export interface ModelInfo {
  engine: EngineId;
  modelId: string;
  name?: string;
  digest?: string;
  sizeBytes?: number;
  /**
   * Engine-measured non-KV footprint (weights plus runtime allocations) from the last
   * start, when the engine reports it. Sizes later fits at the measured total instead of
   * the download size; absent reads as unmeasured.
   */
  measuredFootprintBytes?: number;
  /** Local admission projection, not measured usage or a persisted hardware fact. */
  hipfireFit?: HipfireFit;
  format?: string;
  architecture?: string;
  quantVariant?: string;
  capabilities: CapabilityKind[];
  /** False when no engine metadata or operator declaration declares the capabilities. */
  capabilitiesKnown: boolean;
  state: ModelState;
  contextLength?: number;
  trainedMaxContext?: number;
  /** KV-cache sizing evidence (preset, pull resolution, or engine metadata) for footprint estimates. */
  kv?: KvEvidence;
  /**
   * The KV cache mode/dtype the engine itself reports serving this model with (for example
   * Hipfire `q8`), when it reports one. Sizes the KV term of footprint estimates; absent
   * keeps the estimator's conservative default.
   */
  kvCacheDtype?: string;
  storeRoot?: string;
  storePath?: string;
  endpoint?: EngineEndpoint;
  /** The launch declaration for custom-image models, carried so configuration can round-trip it. */
  declaration?: CustomImageDeclaration;
  /** Requests currently executing, only where the engine reports them (never estimated). */
  activeRequests?: number;
  /** Requests queued behind capacity, only where the engine reports them (never estimated). */
  waitingRequests?: number;
  /** Configured concurrent-request capacity (for example vLLM `maxNumSeqs`), where the profile set it. */
  maxConcurrent?: number;
  lastUsedAt?: number;
}

/**
 * One pullable catalogue offering an engine reports without downloading: its pull reference
 * (for Hipfire, a registry tag), display facts where the engine reports them, and whether this
 * machine already holds it. A catalogue entry is not a model: nothing is installed until pulled.
 */
export interface CatalogueEntry {
  engine: EngineId;
  /** The exact reference a pull queues with (a Hipfire registry tag, for example). */
  tag: string;
  /** Engine-reported display/file name when it differs from the tag. */
  name?: string;
  sizeBytes?: number;
  quantVariant?: string;
  /** The engine's own one-line description of the offering, when reported. */
  description?: string;
  /** Declared minimum VRAM to serve it, when the engine reports one. */
  minVramBytes?: number;
  /** Whether this machine already holds the entry (the engine's own report). */
  downloaded?: boolean;
}

/** Per-model residency policy: pinned manual, or on-demand with an optional idle TTL. */
export interface ResidencyPolicy {
  mode: "manual" | "on_demand";
  idleTtlSeconds?: number;
}

/** Per-engine resident budget. */
export interface ResidentBudget {
  maxModels: number;
  maxBytes?: number;
}

/** Fields every engine profile may carry; engine-specific extras live on the variants below. */
export interface BaseProfile {
  contextLength?: number;
  storeRoot?: string;
  bindHost?: string;
  bindPort?: number;
  /** Explicit owner opt-in to bind beyond loopback; local engine APIs are usually unauthenticated. */
  nonLoopbackOptIn?: boolean;
  kvCacheDtype?: string;
  device?: string;
  residency?: ResidencyPolicy;
  residentBudget?: ResidentBudget;
}

/** An operator's custom-image declaration, machine-local; secret values never travel with it. */
export interface CustomImageDeclaration {
  id: string;
  /** Human display name (a preset's model reference); falls back to the id when absent. */
  label?: string;
  image: string;
  argv: string[];
  /** Published loopback port on the host. */
  port: number;
  /** Port inside the container; defaults to `port`. */
  containerPort?: number;
  /** Extra `docker run` flags before the image (for example `--gpus=all`), one token each. */
  gpuFlags?: string[];
  /** Bind mounts (`host:container:mode`) added to the launch, in order. */
  mounts?: string[];
  healthPath: string;
  /** Prometheus-style metrics path for request-load gauges (vLLM-family images), when exposed. */
  metricsPath?: string;
  capabilities: CapabilityKind[];
  /** Environment variable names whose values the host supplies; values are never carried. */
  envNames: string[];
  endpointKind: EndpointKind;
  /** Path appended to the published loopback URL for the endpoint descriptor (for example `/v1`). */
  endpointPath?: string;
  /** Model reference substituted for `{model}` argv tokens; defaults to `id`. */
  reference?: string;
  /** Context substituted for `{context}` argv tokens when no profile context is set. */
  defaultContextLength?: number;
  /** Estimate evidence carried by code presets so VRAM estimates need no resolution round-trip. */
  trainedMaxContext?: number;
  kv?: KvEvidence;
  weightsBytes?: number;
}

/** User-owned tuning profile, discriminated by engine; re-validated by the Worker before launch. */
export type EngineProfile =
  | (BaseProfile & { engine: "docker-model-runner" })
  | (BaseProfile & {
      engine: "vllm-docker";
      image?: string;
      gpuFlags?: string[];
      /** Extra launch arguments appended after the managed flags, one token each. */
      extraArgs?: string[];
      maxNumSeqs?: number;
      /** GPUs across which the model spreads under tensor parallelism; unset is single-GPU. */
      tensorParallelSize?: number;
      /** GPUs across which layers spread under pipeline parallelism; unset is single-GPU. */
      pipelineParallelSize?: number;
      /** Fraction (0–1) of each selected GPU's memory the engine may use; unset is the engine default. */
      gpuMemoryUtilization?: number;
      /** Allow the repository's custom modeling code to execute (`--trust-remote-code`); unset/false never passes it. */
      trustRemoteCode?: boolean;
      /** Exact KV cache size in bytes (`--kv-cache-memory-bytes`); when set it overrides `gpuMemoryUtilization` and automatic sizing. */
      kvCacheMemoryBytes?: number;
      /** Disable the extensible KV cache (`--no-enable-extensible-kv-cache`); unset reads as disabled (the Radium default), explicit `false` keeps the engine's growable cache. */
      disableExtensibleKvCache?: boolean;
      /** Skip compilation/CUDA-graph capture (`--enforce-eager`); unset/false is the engine default. */
      enforceEager?: boolean;
      /** Reasoning parser name (`--reasoning-parser <name>`); unset passes no flag (thinking stays inline). */
      reasoningParser?: string;
      /** Tool-call parser name (`--enable-auto-tool-choice --tool-call-parser <name>`); unset passes neither flag. */
      toolCallParser?: string;
    })
  | (BaseProfile & {
      engine: "ollama";
      keepAlive?: string;
      /** Binary/service (default) or a Radium-managed `radium-ollama` Docker container. */
      runMode?: "binary" | "docker";
      /** Docker mode image override; unset resolves the official image for the GPU vendor. */
      image?: string;
    })
  | (BaseProfile & {
      engine: "hipfire";
      /** Host binary + owned daemon (default) or a Radium-managed `radium-hipfire` Docker container. */
      runMode?: "binary" | "docker";
      /** Docker mode image override; unset is the published Hipfire image. */
      image?: string;
      /**
       * Hipfire's idle-unload timeout in seconds, passed as `--idle-timeout` to the owned
       * daemon spawn / the Docker container's serve command. `0` is never unload; unset
       * passes no flag and Hipfire's own configuration governs (300s unconfigured).
       */
      idleTimeoutSeconds?: number;
    })
  | (BaseProfile & { engine: "custom-image"; declaration: CustomImageDeclaration });

/** Options shared by lifecycle operations. */
export interface OperationOptions {
  /** Explicit recovery of a managed daemon only, never a model load. */
  dockerAction?: "start" | "restart";
  signal?: AbortSignal;
  profile?: EngineProfile;
  /** Reported as the operation advances; never held open by a caller. */
  onProgress?: (progress: OperationProgress) => void;
}

/** Progress snapshot for a long-running operation. */
export interface OperationProgress {
  state: "pending" | "running" | "succeeded" | "failed";
  progressPercent?: number;
}

/** A pull request: the chosen variant is part of the reference, never substituted silently. */
export interface PullRequest {
  /** Engine-native tag, Hugging Face reference, or resolved reference name. */
  reference: string;
  /**
   * The stored profile for this pull when the host resolved one (engine-level or exact), so
   * engine-specific run modes (e.g. Hipfire Docker exec) apply to the pull itself.
   */
  profile?: EngineProfile;
  variant?: string;
  /** Runtime image to ensure for Docker-backed engines; defaults to the profile/preset/default. */
  image?: string;
  contextLength?: number;
  experimentalContext?: boolean;
  storeRoot?: string;
  signal?: AbortSignal;
  onProgress?: (progress: OperationProgress) => void;
}

/** Captured result of one process invocation (argv arrays only, never a shell string). */
export interface ProcessRunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/**
 * Run one argv-array command with privilege (sudo) for a single install command. The host
 * implementation feeds the owner's password on the process's stdin; the password itself never
 * appears in this package's types, argv, logs, or results. Absent means no password was supplied:
 * privileged steps then report `LOCAL_AI_SUDO_REQUIRED` instead of running.
 */
export type PrivilegedRunner = (
  file: string,
  args: string[],
  options?: { signal?: AbortSignal; timeoutMs?: number },
) => Promise<ProcessRunResult>;

/** What an explicit install operation should make ready, without downloading model weights. */
export interface InstallRequest {
  /** Docker image to pull for Docker-backed engines; defaults to profile/preset/default image. */
  image?: string;
  /**
   * Run mode the install should ready (binary engines only): `docker` pulls the engine image
   * instead of the user-space binary / instructions. The Worker host fills it from the stored
   * profile; unset is binary.
   */
  runMode?: "binary" | "docker";
  /** Custom-image declaration (preset) id whose image should be pulled. */
  modelId?: string;
  /** Privileged runner carrying the command's ephemeral sudo authorization, when supplied. */
  runPrivileged?: PrivilegedRunner;
  signal?: AbortSignal;
  onProgress?: (progress: OperationProgress) => void;
}

/** Outcome of an install when it completes without throwing a fixed code. */
export interface InstallResult {
  status: "installed";
}

/**
 * What an explicit uninstall operation should remove: the engine's own install. Model weights
 * stay — with one scoped exception: a built-in preset's uninstall also deletes the weights the
 * preset downloaded into the shared HF cache it alone mounts (see the custom adapter).
 */
export interface UninstallRequest {
  /** Docker image to remove for Docker-backed engines; defaults to the profile/preset/default image. */
  image?: string;
  /** Run mode whose install to remove (binary engines): `docker` removes container + image, never volumes. */
  runMode?: "binary" | "docker";
  /** Custom-image declaration (preset) id whose image should be removed. */
  modelId?: string;
  signal?: AbortSignal;
  onProgress?: (progress: OperationProgress) => void;
}

/** Outcome of an uninstall when it completes without throwing a fixed code. */
export interface UninstallResult {
  status: "uninstalled";
}

/**
 * Persisted per-model estimate facts: the resolution/preset evidence a footprint estimate needs
 * after the pull that captured it, keyed by (engine, modelId) on the machine.
 */
export interface ModelFacts {
  engine: EngineId;
  modelId: string;
  sizeBytes?: number;
  format?: string;
  architecture?: string;
  quantVariant?: string;
  trainedMaxContext?: number;
  kv?: KvEvidence;
  /** KV cache mode/dtype the engine reported for this model, learned while resident. */
  kvCacheDtype?: string;
}

/** Create a model in this engine from weights already on the machine (no download). */
export interface LocalImportRequest {
  /** Local GGUF file for single-file engines. */
  sourceFile?: string;
  /** Local safetensors directory for repository engines. */
  sourceDir?: string;
  /** Content digest the source was indexed under. */
  digest: string;
  modelId?: string;
  signal?: AbortSignal;
}

/** What an adapter can serve, for preflight routing across engines (installed or not). */
export interface EngineCapabilityMatrix {
  engine: EngineId;
  /** Formats this engine can serve, e.g. `gguf`, `safetensors-awq`, `safetensors`. */
  formats: string[];
  /** Architectures this engine can serve, when it restricts them. */
  architectures?: string[];
  unloadSupport: UnloadSupport;
}

/**
 * One engine adapter. Operations an engine cannot do natively report `LOCAL_AI_UNSUPPORTED`
 * (or `unloadSupport: "unsupported"`) instead of faking a state the engine never reached.
 * Implementations must only ever target loopback unless the profile explicitly opts in.
 */
export interface EngineAdapter {
  readonly id: EngineId;
  /** Present (with version) or unavailable (with a fixed reason); installs nothing. */
  detect(signal?: AbortSignal): Promise<EngineDetection>;
  /** The capability matrix preflight routes formats through, detected or not. */
  capabilityMatrix(): EngineCapabilityMatrix;
  list(signal?: AbortSignal): Promise<ModelInfo[]>;
  /**
   * Pullable offerings this engine reports without downloading (Hipfire's registry, today).
   * Optional: adapters with no such listing omit it, and the manager then contributes no
   * catalogue entries for that engine. Reporting only — installs and downloads nothing.
   */
  catalogue?(signal?: AbortSignal): Promise<CatalogueEntry[]>;
  inspect(modelId: string, signal?: AbortSignal): Promise<ModelInfo | null>;
  pull(request: PullRequest): Promise<ModelInfo>;
  remove(modelId: string, options?: OperationOptions): Promise<void>;
  load(modelId: string, options?: OperationOptions): Promise<ModelInfo>;
  unload(modelId: string, options?: OperationOptions): Promise<ModelInfo>;
  /** Start serving: a model where the engine has one, else the engine daemon itself. */
  start(modelId: string | undefined, options?: OperationOptions): Promise<ModelInfo | null>;
  stop(modelId: string | undefined, options?: OperationOptions): Promise<ModelInfo | null>;
  health(signal?: AbortSignal): Promise<boolean>;
  /** Bounded log tail; excerpts stay local and are never relayed verbatim to the server. */
  tailLog(lines?: number, signal?: AbortSignal): Promise<string[]>;
  /** Where this engine's bytes live, whether they can move, and how much they use. */
  storeRoot(signal?: AbortSignal): Promise<StoreRootInfo>;
  /** Import existing local weights into this engine without downloading (where supported). */
  importLocal?(request: LocalImportRequest): Promise<ModelInfo>;
  /** Relocate this engine's store natively where it can; otherwise the core store module moves files. */
  relocateStore?(request: RelocateRequest): Promise<void>;
  /**
   * Make this engine ready to use (binary present, runtime image pulled) without downloading
   * model weights. Optional: an adapter without it reports install as unsupported. Privileged
   * steps run only through `request.runPrivileged`; without it they fail `LOCAL_AI_SUDO_REQUIRED`
   * and steps no automation can perform fail `LOCAL_AI_UNSUPPORTED` (owner instructions).
   */
  install?(request: InstallRequest): Promise<InstallResult>;
  /**
   * Remove this engine's own install (runtime image or user-space binary) without touching
   * model weights — except a built-in preset's cached weights, which its own uninstall deletes
   * (see {@link UninstallRequest}). Optional: an adapter without it reports uninstall as
   * unsupported, as do engines whose install Radium never owned (system packages, vendor
   * installers).
   */
  uninstall?(request: UninstallRequest): Promise<UninstallResult>;
  /** Stop every child process this adapter owns. */
  close(): Promise<void>;
}

/** Effective store root facts for one engine. */
export interface StoreRootInfo {
  engine: EngineId;
  /** Undefined when the engine fully manages its store and only reports bytes. */
  root?: string;
  bytesUsed?: number;
  /** False for engine-managed stores (DMR); relocation then reports unsupported. */
  relocatable: boolean;
}

/** A store relocation: stop, move, verify via the engine listing, roll back on failure. */
export interface RelocateRequest {
  engine: EngineId;
  modelId?: string;
  fromRoot: string;
  toRoot: string;
  signal?: AbortSignal;
  onProgress?: (progress: OperationProgress) => void;
}

/** One variant of a resolved reference, with its byte size when known. */
export interface ResolvedVariant {
  id: string;
  label?: string;
  format?: string;
  sizeBytes?: number;
  digest?: string;
}

/** KV-cache sizing evidence from config/GGUF metadata. */
export interface KvEvidence {
  layers: number;
  kvHeads: number;
  headDim: number;
}

/** Hipfire's pre-load projection for one artifact and its default cache layout. */
export interface HipfireFit {
  baseBytes: number;
  bytesPerToken: number;
  kvMode: string;
  contextLength?: number;
}

/** A model reference resolved without downloading weights. */
export interface ResolvedReference {
  reference: string;
  source: "huggingface" | "engine-tag" | "url" | "custom";
  repo?: string;
  revision?: string;
  file?: string;
  format?: string;
  architecture?: string;
  gated: "public" | "gated" | "private" | "unknown";
  /** Machine-local credential needed (an env var name), never a value. */
  authRequired?: string;
  trainedMaxContext?: number;
  kv?: KvEvidence;
  variants: ResolvedVariant[];
}

/** One GPU as the host enumerates it: identity when a vendor probe names it, VRAM when measured. */
export interface HardwareDevice {
  index: number;
  name?: string;
  vendor?: string;
  vramTotalBytes?: number;
  vramUsedBytes?: number;
}

/** Machine memory facts for preflight; absence degrades verdicts to unknown hardware. */
export interface HardwareSnapshot {
  vramBytes?: number;
  freeRamBytes?: number;
  totalRamBytes?: number;
  /** Free bytes by store root when known; the preflight also stats the target root directly. */
  diskFreeBytes?: number;
  /** Per-GPU figures behind the aggregate, when the host enumerated devices. */
  devices?: HardwareDevice[];
}

/** Injectable process runner: argv arrays only, never shell strings. */
export interface ProcessRunner {
  run(
    file: string,
    args: string[],
    options?: {
      signal?: AbortSignal;
      timeoutMs?: number;
      env?: Record<string, string>;
      /** Extra stdin text fed to the child (used only by host privileged runners, never logged). */
      stdin?: string;
    },
  ): Promise<ProcessRunResult>;
}

/** Owned child process handle for engine daemons/serve commands. */
export interface OwnedChild {
  pid?: number;
  stop(): Promise<void>;
  onExit(listener: () => void): void;
}

/** Platform-neutral dependencies every adapter receives; nothing reaches for globals itself. */
export interface LocalAiDeps {
  fetch?: typeof fetch;
  process?: ProcessRunner;
  /** Spawn an owned engine child (daemon/serve); registered before readiness completes. */
  spawnOwned?: (
    file: string,
    args: string[],
    options?: { env?: Record<string, string>; signal?: AbortSignal },
  ) => OwnedChild;
  /** Resolve a binary name on PATH, or return its path unchanged when it contains a separator. */
  which?: (name: string) => string | null;
  env?: Record<string, string | undefined>;
  homeDir?: string;
  stateDirectory?: string;
  now?: () => number;
  /** Base-URL overrides per engine (tests point these at stub servers). */
  endpoints?: Partial<Record<EngineId, string>>;
  dockerBinary?: string;
  /**
   * Host-injected privileged runner for Docker access elevation: when the daemon socket refuses
   * this account, Docker invocations retry once through it (the Worker host backs it with the
   * owner's stored sudo credential). Absent in the host-local CLI, which never elevates.
   */
  runPrivileged?: PrivilegedRunner;
  /** Explicit Ollama binary path (state-directory user install wins over PATH when present). */
  ollamaBinary?: string;
  hipfireBinary?: string;
  /** Load persisted per-model estimate facts (Worker config); merged into snapshots when present. */
  loadModelFacts?: () => ModelFacts[] | Promise<ModelFacts[]>;
  /** Persist per-model estimate facts captured at pull time (Worker config). */
  saveModelFacts?: (facts: ModelFacts[]) => void | Promise<void>;
  /** Machine-local custom-image declarations (plus any in `stateDirectory`). */
  customImages?: CustomImageDeclaration[];
  /** Machine-metrics snapshot when available; `null` degrades preflight hardware to unknown. */
  hardware?: () => Promise<HardwareSnapshot | null>;
  /** Free disk bytes under a root, injected in tests; defaults to `statfs`. */
  diskFree?: (root: string) => Promise<number | undefined>;
}
