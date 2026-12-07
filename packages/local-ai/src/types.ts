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
}

/** One managed model as its engine observes it on this machine. */
export interface ModelInfo {
  engine: EngineId;
  modelId: string;
  name?: string;
  digest?: string;
  sizeBytes?: number;
  format?: string;
  architecture?: string;
  quantVariant?: string;
  capabilities: CapabilityKind[];
  /** False when no engine metadata or operator declaration declares the capabilities. */
  capabilitiesKnown: boolean;
  state: ModelState;
  contextLength?: number;
  trainedMaxContext?: number;
  storeRoot?: string;
  storePath?: string;
  endpoint?: EngineEndpoint;
  lastUsedAt?: number;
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
  image: string;
  argv: string[];
  port: number;
  healthPath: string;
  capabilities: CapabilityKind[];
  /** Environment variable names whose values the host supplies; values are never carried. */
  envNames: string[];
  endpointKind: EndpointKind;
}

/** User-owned tuning profile, discriminated by engine; re-validated by the Worker before launch. */
export type EngineProfile =
  | (BaseProfile & { engine: "docker-model-runner" })
  | (BaseProfile & {
      engine: "vllm-docker";
      image?: string;
      gpuFlags?: string[];
      maxNumSeqs?: number;
    })
  | (BaseProfile & { engine: "ollama"; keepAlive?: string })
  | (BaseProfile & { engine: "hipfire" })
  | (BaseProfile & { engine: "custom-image"; declaration: CustomImageDeclaration });

/** Options shared by lifecycle operations. */
export interface OperationOptions {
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
  variant?: string;
  contextLength?: number;
  experimentalContext?: boolean;
  storeRoot?: string;
  signal?: AbortSignal;
  onProgress?: (progress: OperationProgress) => void;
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

/** Machine memory facts for preflight; absence degrades verdicts to unknown hardware. */
export interface HardwareSnapshot {
  vramBytes?: number;
  freeRamBytes?: number;
  totalRamBytes?: number;
  /** Free bytes by store root when known; the preflight also stats the target root directly. */
  diskFreeBytes?: number;
}

/** Injectable process runner: argv arrays only, never shell strings. */
export interface ProcessRunner {
  run(
    file: string,
    args: string[],
    options?: { signal?: AbortSignal; timeoutMs?: number; env?: Record<string, string> },
  ): Promise<{ stdout: string; stderr: string; exitCode: number }>;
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
  hipfireBinary?: string;
  /** Machine-local custom-image declarations (plus any in `stateDirectory`). */
  customImages?: CustomImageDeclaration[];
  /** Machine-metrics snapshot when available; `null` degrades preflight hardware to unknown. */
  hardware?: () => Promise<HardwareSnapshot | null>;
  /** Free disk bytes under a root, injected in tests; defaults to `statfs`. */
  diskFree?: (root: string) => Promise<number | undefined>;
}
