import {
  LocalAiError,
  defaultProcessRunner,
  localAiErrorCode,
  selectVariant,
  type EngineId,
  type EngineProfile,
  type InstallRequest,
  type InstallResult,
  type LocalAiSnapshot,
  type ManagerPreflightInput,
  type ModelInfo,
  type OperationProgress,
  type PreflightVerdict,
  type PrivilegedRunner,
  type PullRequest,
  type RelocateRequest,
  type ResolvedReference,
  type ResidencyDesired,
  type UninstallRequest,
  type UninstallResult,
} from "local-ai";
import type { ManagerOperationOptions } from "local-ai/manager";
import type { BaseProfile } from "local-ai/types";
import type { LocalAiCommandPayload, LocalAiErrorCode } from "contracts/local-ai/contract";
import type { LocalAiTuningProfile } from "contracts/local-ai/profiles";

import { AcpLifecycle } from "../acp/lifecycle.js";
import type { WorkerSudoCredentialStore } from "../auth/credentials.js";
import type { WorkerTrust } from "../e2ee/trust.js";
import { LocalAiConfig } from "./config.js";
import { buildLocalAiReport } from "./report.js";
import { LocalAiRefusal, verifyLocalAiCommand, type VerifiedLocalAiCommand } from "./signed.js";
import type { LocalAiClaim, LocalAiTransport } from "./transport.js";

/** Minimum spacing between progress-driven reports during one long operation. Each report rebuilds a full engine snapshot, so this stays well above the progress-tick cadence and below the 30s periodic report. */
const PROGRESS_REPORT_MS = 15_000;
/** Bounded wait for in-flight engine work during shutdown. */
const CLOSE_TAILS_MS = 2_000;

/**
 * The `local-ai` manager surface the host drives: only the methods the signed-command mapping
 * calls, structurally, so tests inject a fake without constructing real engines. The real
 * `LocalAiManager` satisfies it.
 */
export interface LocalAiManagerLike {
  snapshot(opts?: { residency?: ResidencyDesired; signal?: AbortSignal }): Promise<LocalAiSnapshot>;
  setResidencyDesired(desired: ResidencyDesired): void;
  pull(req: PullRequest & { clientId?: string; engine: EngineId }): Promise<ModelInfo>;
  load(engine: EngineId, modelId: string, opts?: ManagerOperationOptions): Promise<ModelInfo>;
  unload(engine: EngineId, modelId: string, opts?: ManagerOperationOptions): Promise<ModelInfo>;
  remove(engine: EngineId, modelId: string, opts?: ManagerOperationOptions): Promise<void>;
  start(
    engine: EngineId,
    modelId?: string,
    opts?: ManagerOperationOptions,
  ): Promise<ModelInfo | null>;
  stop(
    engine: EngineId,
    modelId?: string,
    opts?: ManagerOperationOptions,
  ): Promise<ModelInfo | null>;
  install(engine: EngineId, req: InstallRequest & { clientId?: string }): Promise<InstallResult>;
  uninstall(
    engine: EngineId,
    req: UninstallRequest & { clientId?: string },
  ): Promise<UninstallResult>;
  resolveReference(reference: string, clientId?: string): Promise<ResolvedReference>;
  preflight(input: ManagerPreflightInput): Promise<PreflightVerdict>;
  relocate(req: RelocateRequest & { clientId?: string }): Promise<void>;
  close(): Promise<void>;
}

/** Host construction options: the state directory backing machine-local config, and a clock seam. */
export interface LocalAiHostOptions {
  stateDirectory?: string;
  now?: () => number;
  /** Preloaded configuration (the startup wiring shares one instance with the manager). */
  config?: LocalAiConfig;
  /**
   * The owner-stored sudo credential on this machine (its credential store). Absent disables the
   * stored-credential command kinds and falls installs back to one-time passwords/instructions.
   */
  sudoCredentials?: WorkerSudoCredentialStore;
}

/** Per-execution context handed to the command mapping: identity, abort signal, progress hook. */
interface OperationContext {
  clientId: string;
  signal: AbortSignal;
  onProgress: (progress: OperationProgress) => void;
}

/** The serialization key of a command: per engine, so different engines' pulls may overlap. */
function engineKeyFor(payload: LocalAiCommandPayload): string {
  if ("engine" in payload) return `engine:${payload.engine}`;
  if (payload.kind === "retune") return `engine:${payload.profile.engine}`;
  return "worker";
}

/**
 * Image and run mode carried by a stored profile, for install/uninstall: the vLLM image, and
 * the Ollama/Hipfire image + run mode. Other engines carry neither here.
 */
function storedDockerFields(profile: LocalAiTuningProfile | undefined): {
  image?: string;
  runMode?: "binary" | "docker";
} {
  if (profile?.engine === "ollama" || profile?.engine === "hipfire") {
    return { image: profile.image, runMode: profile.runMode };
  }
  if (profile?.engine === "vllm-docker") return { image: profile.image };
  return {};
}

/** Translate a contracts tuning profile onto the manager's engine profile (re-validated on save). */
function toManagerProfile(profile: LocalAiTuningProfile): EngineProfile {
  const base: BaseProfile = {
    contextLength: profile.contextLength,
    storeRoot: profile.storeRoot,
    bindHost: profile.bindHost,
    bindPort: profile.bindPort,
    nonLoopbackOptIn: profile.nonLoopbackOptIn,
    kvCacheDtype: profile.kvCacheDtype,
    device: profile.device,
    residency: profile.residency ? { ...profile.residency } : undefined,
    residentBudget: profile.residentBudget ? { ...profile.residentBudget } : undefined,
  };
  switch (profile.engine) {
    case "vllm-docker":
      return {
        ...base,
        engine: profile.engine,
        image: profile.image,
        gpuFlags: profile.gpuFlags ? [...profile.gpuFlags] : undefined,
        extraArgs: profile.extraArgs ? [...profile.extraArgs] : undefined,
        maxNumSeqs: profile.maxNumSeqs,
        tensorParallelSize: profile.tensorParallelSize,
        pipelineParallelSize: profile.pipelineParallelSize,
        gpuMemoryUtilization: profile.gpuMemoryUtilization,
        trustRemoteCode: profile.trustRemoteCode,
        kvCacheMemoryBytes: profile.kvCacheMemoryBytes,
        disableExtensibleKvCache: profile.disableExtensibleKvCache,
        enforceEager: profile.enforceEager,
        reasoningParser: profile.reasoningParser,
        toolCallParser: profile.toolCallParser,
      };
    case "ollama":
      return {
        ...base,
        engine: profile.engine,
        keepAlive: profile.keepAlive,
        runMode: profile.runMode,
        image: profile.image,
      };
    case "hipfire":
      return {
        ...base,
        engine: profile.engine,
        runMode: profile.runMode,
        image: profile.image,
        idleTimeoutSeconds: profile.idleTimeoutSeconds,
      };
    case "custom-image":
      return {
        ...base,
        engine: profile.engine,
        declaration: {
          ...profile.declaration,
          argv: [...profile.declaration.argv],
          capabilities: [...profile.declaration.capabilities],
          envNames: [...profile.declaration.envNames],
          gpuFlags: profile.declaration.gpuFlags ? [...profile.declaration.gpuFlags] : undefined,
          mounts: profile.declaration.mounts ? [...profile.declaration.mounts] : undefined,
        },
      };
    default:
      return { ...base, engine: profile.engine };
  }
}

/**
 * The privileged runner for one install command: `sudo -S` with the owner's password fed on
 * stdin (never argv, where any local process could read it, and never logged). The password
 * lives only in this closure for the duration of the command; adapters receive fixed-code
 * results and never see the value.
 */
function sudoRunner(password: string): PrivilegedRunner {
  return (file, args, options) =>
    defaultProcessRunner.run("sudo", ["-S", "-p", "", "--", file, ...args], {
      signal: options?.signal,
      timeoutMs: options?.timeoutMs ?? 600_000,
      stdin: `${password}\n`,
    });
}

/**
 * The deps-level privileged runner for Docker access elevation: loads the stored sudo password
 * per invocation (nothing is cached between calls, so storing or clearing applies without a
 * restart) and feeds it on stdin exactly like a one-command install runner. Throws the sudo
 * outcome when nothing usable is stored; the Docker runner reads that as "cannot elevate" and
 * keeps reporting the socket refusal.
 */
export function storedSudoRunner(load: () => Promise<string | null>): PrivilegedRunner {
  return async (file, args, options) => {
    const password = await load().catch(() => null);
    if (password === null || password === "") {
      throw new LocalAiError("LOCAL_AI_SUDO_REQUIRED");
    }
    return sudoRunner(password)(file, args, options);
  };
}

/**
 * Hosts the `local-ai` engine package under the Worker's lifecycle: claims owner-signed commands
 * from the machine queue, verifies each before any engine action, executes it through the manager
 * serialized per engine, and sends bounded reports. Delivery of reports and finishes reuses
 * {@link AcpLifecycle} (delivery-only retry; its permanent-failure rule — an `AcpRefusal` or a
 * tRPC 4xx other than token/timeout/throttle — is accepted because a refused report or finish
 * must never re-execute an engine operation). Detection and reporting failures are never fatal:
 * the host retries on the next notice, `sync` or poll.
 */
export class LocalAiHost {
  private readonly lifecycle = new AcpLifecycle();
  private readonly tails = new Map<string, Promise<void>>();
  private readonly claimed = new Set<string>();
  private readonly opControllers = new Set<AbortController>();
  private readonly unsubscribers: (() => void)[] = [];
  private readonly retryInterval: NodeJS.Timeout;
  private readonly reportInterval: NodeJS.Timeout;
  private readonly now: () => number;
  private readonly sudoCredentials: WorkerSudoCredentialStore | undefined;
  private readonly configPromise: Promise<LocalAiConfig>;
  private pending: { id: string }[] = [];
  private available = false;
  private stopped = false;
  private recovered = false;
  private initialized = false;
  private pumping = false;
  private commandDirty = false;
  private reporting = false;
  private reportDirty = false;
  private initializing: Promise<void> | undefined;
  private closePromise: Promise<void> | undefined;

  constructor(
    private readonly transport: LocalAiTransport,
    private readonly trust: WorkerTrust,
    private readonly manager: LocalAiManagerLike,
    options: LocalAiHostOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.sudoCredentials = options.sudoCredentials;
    if (options.config) {
      this.configPromise = Promise.resolve(options.config);
    } else {
      this.configPromise = LocalAiConfig.open(options.stateDirectory);
    }
    this.retryInterval = setInterval(() => {
      void this.connect();
      void this.pump();
    }, 1_000);
    this.reportInterval = setInterval(() => {
      void this.reportState();
    }, 30_000);
  }

  /**
   * Control availability gates recovery, claims and report building; delivery retries already
   * queued wait inside the lifecycle. Engine operations in flight keep running (their manager
   * signal is not aborted) but finish delivery queues until reconnected.
   */
  setAvailable(value: boolean): void {
    const reconnected = value && !this.available;
    this.available = value;
    this.lifecycle.setAvailable(value);
    if (!value || this.stopped) return;
    void this.connect();
    if (reconnected && this.initialized) {
      void this.pump();
      void this.reportState();
    }
  }

  /** Re-read point for downlink notices: (re)connect if needed, then claim pending and report. */
  refresh(): void {
    if (this.stopped) return;
    void this.connect();
    void this.pump();
    void this.reportState();
  }

  private async connect(): Promise<void> {
    if (!this.available || this.stopped || this.initialized || this.initializing) return;
    this.initializing = (async () => {
      // Commands claimed by a previous process fail before this one follows any state, and are
      // never auto-resumed: recovery runs exactly once, before the first commands read.
      if (!this.recovered) {
        await this.transport.recover();
        this.recovered = true;
      }
      if (this.stopped) return;
      this.unsubscribers.push(
        this.transport.commands((assignments) => {
          this.pending = assignments;
          this.commandDirty = true;
          const pending = new Set(assignments.map((assignment) => assignment.id));
          for (const command of this.claimed)
            if (!pending.has(command)) this.claimed.delete(command);
          void this.pump();
        }),
      );
      this.initialized = true;
      void this.reportState();
      void this.pump();
    })()
      .catch(() => undefined)
      .finally(() => {
        this.initializing = undefined;
      });
    await this.initializing;
  }

  private async pump(): Promise<void> {
    if (!this.initialized || !this.available || this.stopped || this.pumping) return;
    this.pumping = true;
    this.commandDirty = false;
    try {
      for (const assignment of this.pending) {
        if (!this.available || this.stopped) return;
        if (this.claimed.has(assignment.id)) continue;
        let claim: LocalAiClaim | null;
        try {
          claim = await this.transport.claim({ commandId: assignment.id });
        } catch {
          return;
        }
        if (!claim) continue;
        this.claimed.add(claim.commandId);
        let verified: VerifiedLocalAiCommand;
        try {
          verified = await verifyLocalAiCommand(this.trust, claim, this.now());
        } catch (error) {
          // A definitive refusal runs no engine action. A trust throw after the claim is also
          // terminal here: the payload was single-claim consumed, so an honest `LOCAL_AI_FAILED`
          // replaces an impossible retry.
          const code = error instanceof LocalAiRefusal ? error.code : "LOCAL_AI_FAILED";
          void this.deliverFinish(claim.commandId, "failed", code);
          continue;
        }
        const key = engineKeyFor(verified.payload);
        const work = (this.tails.get(key) ?? Promise.resolve())
          .catch(() => undefined)
          .then(() => this.execute(claim, verified))
          .catch(() => undefined);
        this.tails.set(key, work);
        void work.finally(() => {
          if (this.tails.get(key) === work) this.tails.delete(key);
        });
      }
    } finally {
      this.pumping = false;
      if (this.commandDirty) void this.pump();
    }
  }

  /** Run one verified command to a terminal receipt; the receipt carries the fixed code and any bounded engine-output excerpt. */
  private async execute(claim: LocalAiClaim, verified: VerifiedLocalAiCommand): Promise<void> {
    if (this.stopped) {
      await this.deliverFinish(claim.commandId, "failed", "LOCAL_AI_FAILED");
      return;
    }
    const controller = new AbortController();
    this.opControllers.add(controller);
    let lastReportAt: number | null = null;
    const context: OperationContext = {
      clientId: claim.clientId,
      signal: controller.signal,
      onProgress: () => {
        const at = this.now();
        if (lastReportAt !== null && at - lastReportAt < PROGRESS_REPORT_MS) return;
        lastReportAt = at;
        void this.reportState();
      },
    };
    let failure: LocalAiErrorCode | undefined;
    let failureDetail: string[] | undefined;
    try {
      await this.applyCommand(claim, verified.payload, context);
    } catch (error) {
      failure = localAiErrorCode(error);
      // The manager rethrows the adapter's LocalAiError, excerpt intact; it rides the receipt
      // beside the code so the durable command row explains the failure too.
      if (error instanceof LocalAiError) failureDetail = error.detail;
    } finally {
      this.opControllers.delete(controller);
    }
    await this.reportState();
    await this.deliverFinish(claim.commandId, failure ? "failed" : "done", failure, failureDetail);
  }

  /** The contracts-payload to manager mapping, one branch per command kind. */
  private async applyCommand(
    claim: LocalAiClaim,
    payload: LocalAiCommandPayload,
    context: OperationContext,
  ): Promise<void> {
    switch (payload.kind) {
      case "pull": {
        const config = await this.config();
        const storeRoot = payload.storeRoot ?? config.engineStoreRoot(payload.engine);
        const storedProfile = config.profileFor(payload.engine, payload.reference);
        const image = storedProfile?.engine === "vllm-docker" ? storedProfile.image : undefined;
        await this.manager.pull({
          engine: payload.engine,
          reference: payload.reference,
          variant: payload.variant,
          // The stored profile rides along so mode-aware adapters (Hipfire Docker pull)
          // apply the owner's configured run mode to this pull.
          ...(storedProfile !== undefined ? { profile: toManagerProfile(storedProfile) } : {}),
          ...(image !== undefined ? { image } : {}),
          contextLength: payload.contextLength,
          experimentalContext: payload.experimentalContext,
          ...(storeRoot !== undefined ? { storeRoot } : {}),
          clientId: context.clientId,
          signal: context.signal,
          onProgress: context.onProgress,
        });
        return;
      }
      case "set-sudo-credential": {
        // Stored only in this machine's credential store; the password is block-scoped here and
        // deleted from the verified payload at once, leaving no copy in the host after saving.
        const password = payload.sudoPassword;
        Reflect.deleteProperty(payload, "sudoPassword");
        if (this.sudoCredentials === undefined) throw new LocalAiError("LOCAL_AI_UNSUPPORTED");
        await this.sudoCredentials.save(password);
        return;
      }
      case "clear-sudo-credential": {
        if (this.sudoCredentials === undefined) throw new LocalAiError("LOCAL_AI_UNSUPPORTED");
        await this.sudoCredentials.clear();
        return;
      }
      case "install": {
        const config = await this.config();
        const storedProfile = config.profileFor(payload.engine, payload.modelId ?? undefined);
        // The pop-up's chosen run mode rides the sealed payload and wins for this install;
        // absent, the stored profile's mode applies (binary by default).
        const { image: profileImage, runMode: storedRunMode } = storedDockerFields(storedProfile);
        const runMode = payload.runMode ?? storedRunMode;
        const image = payload.image ?? profileImage;
        // Privilege precedence: this command's own one-time password, else the stored credential,
        // else no runner (the adapter reports instructions). Whichever password is used exists
        // only inside this branch (and the runner closure below): never logged or included in
        // any result the manager can observe, and deleted from the verified payload as soon as
        // the runner exists, leaving the closure as the single holder until the command ends.
        // A one-time password is never saved to the credential store.
        let runPrivileged: PrivilegedRunner | undefined;
        {
          const password = payload.sudoPassword;
          if (password !== undefined) {
            runPrivileged = sudoRunner(password);
          } else if (this.sudoCredentials !== undefined) {
            const stored = await this.sudoCredentials.load().catch(() => null);
            if (stored !== null && stored !== "") runPrivileged = sudoRunner(stored);
          }
        }
        Reflect.deleteProperty(payload, "sudoPassword");
        await this.manager.install(payload.engine, {
          ...(image !== undefined ? { image } : {}),
          ...(runMode !== undefined ? { runMode } : {}),
          ...(payload.modelId !== undefined ? { modelId: payload.modelId } : {}),
          ...(runPrivileged !== undefined ? { runPrivileged } : {}),
          clientId: context.clientId,
          signal: context.signal,
          onProgress: context.onProgress,
        });
        return;
      }
      case "uninstall": {
        const config = await this.config();
        const storedProfile = config.profileFor(payload.engine, payload.modelId ?? undefined);
        const { image: profileImage, runMode } = storedDockerFields(storedProfile);
        const image = payload.image ?? profileImage;
        await this.manager.uninstall(payload.engine, {
          ...(image !== undefined ? { image } : {}),
          ...(runMode !== undefined ? { runMode } : {}),
          ...(payload.modelId !== undefined ? { modelId: payload.modelId } : {}),
          clientId: context.clientId,
          signal: context.signal,
          onProgress: context.onProgress,
        });
        return;
      }
      case "load":
        await this.applyResidencyDesired();
        await this.manager.load(
          payload.engine,
          payload.modelId,
          await this.operationOptions(payload.engine, payload.modelId, context),
        );
        return;
      case "unload":
        await this.manager.unload(
          payload.engine,
          payload.modelId,
          await this.operationOptions(payload.engine, payload.modelId, context),
        );
        return;
      case "remove":
        await this.manager.remove(
          payload.engine,
          payload.modelId,
          await this.operationOptions(payload.engine, payload.modelId, context),
        );
        return;
      case "start": {
        const options = await this.operationOptions(payload.engine, payload.modelId, context);
        if (payload.dockerAction) {
          const engine = payload.engine;
          if (engine !== "hipfire" && engine !== "ollama")
            throw new LocalAiError("LOCAL_AI_UNSUPPORTED");
          const stored = options.profile;
          options.profile =
            stored?.engine === engine
              ? { ...stored, runMode: "docker" }
              : { engine, runMode: "docker" };
          options.dockerAction = payload.dockerAction;
        }
        await this.applyResidencyDesired();
        await this.manager.start(payload.engine, payload.modelId, options);
        return;
      }
      case "stop":
        await this.manager.stop(
          payload.engine,
          payload.modelId,
          await this.operationOptions(payload.engine, payload.modelId, context),
        );
        return;
      case "retune": {
        const config = await this.config();
        await config.saveProfile(payload.profile, payload.modelId);
        await this.applyResidencyDesired(config);
        return;
      }
      case "configure": {
        const config = await this.config();
        if (payload.declaration) await config.saveCustomImage(payload.declaration);
        if (payload.storeRoot) await config.saveEngineStoreRoot(payload.engine, payload.storeRoot);
        return;
      }
      case "relocate": {
        const fromRoot = await this.currentStoreRoot(payload.engine);
        if (!fromRoot) throw new LocalAiError("LOCAL_AI_UNSUPPORTED");
        await this.manager.relocate({
          engine: payload.engine,
          ...(payload.modelId !== undefined ? { modelId: payload.modelId } : {}),
          fromRoot,
          toRoot: payload.toRoot,
          clientId: context.clientId,
          signal: context.signal,
          onProgress: context.onProgress,
        });
        return;
      }
      case "refresh":
        // No engine action: `execute` sends the terminal report right after this branch, and
        // building that report re-detects every engine and re-lists models/hardware — the
        // fresh scan is the result, so the receipt that follows it means "reported".
        return;
      case "resolve":
        await this.manager.resolveReference(payload.reference, claim.clientId);
        return;
      case "preflight":
        await this.runPreflight(payload, claim, context);
        return;
    }
  }

  /**
   * The manager preflights a resolution, not a bare reference: resolve first (no weights move),
   * select the chosen variant, then verdict. A named-but-missing variant selects none, so the
   * verdict reports unknown weights instead of substituting another variant.
   */
  private async runPreflight(
    payload: Extract<LocalAiCommandPayload, { kind: "preflight" }>,
    claim: LocalAiClaim,
    context: OperationContext,
  ): Promise<void> {
    const resolution = await this.manager.resolveReference(payload.reference, claim.clientId);
    const variant = selectVariant(resolution, payload.variant);
    await this.manager.preflight({
      resolution,
      variant: variant ?? (payload.variant !== undefined ? null : undefined),
      contextLength: payload.contextLength,
      experimentalContext: payload.experimentalContext,
      ...(payload.storeRoot !== undefined ? { storeRoot: payload.storeRoot } : {}),
      clientId: context.clientId,
    });
  }

  /** The machine-local configuration, loaded once (from the state directory when given). */
  private config(): Promise<LocalAiConfig> {
    return this.configPromise;
  }

  /** Push stored residency/budgets to the manager when any profile carries them. */
  private async applyResidencyDesired(loaded?: LocalAiConfig): Promise<void> {
    const config = loaded ?? (await this.config());
    const desired = config.residencyDesired();
    if (desired.perModel.size === 0 && desired.budgets.size === 0) return;
    this.manager.setResidencyDesired(desired);
  }

  /** Lifecycle options for a model operation, with the stored profile attached only when found. */
  private async operationOptions(
    engine: EngineId,
    modelId: string | undefined,
    context: OperationContext,
  ): Promise<ManagerOperationOptions> {
    const stored = (await this.config()).profileFor(engine, modelId);
    return {
      clientId: context.clientId,
      signal: context.signal,
      onProgress: context.onProgress,
      ...(stored ? { profile: toManagerProfile(stored) } : {}),
    };
  }

  /** The engine's current reported store root (snapshot first, configured root as fallback). */
  private async currentStoreRoot(engine: EngineId): Promise<string | undefined> {
    try {
      const snapshot = await this.manager.snapshot();
      const reported = snapshot.engines.find((entry) => entry.engine === engine)?.storeRoot;
      if (reported) return reported;
    } catch {
      // Fall through to the configured root below.
    }
    return (await this.config()).engineStoreRoot(engine);
  }

  /** Queue one terminal receipt for delivery-only retry; it never re-executes the operation. */
  private async deliverFinish(
    commandId: string,
    status: "done" | "failed",
    error?: LocalAiErrorCode,
    detail?: string[],
  ): Promise<void> {
    try {
      await this.lifecycle.run(`local-ai-finish:${commandId}`, () =>
        this.transport.finish(
          error
            ? { commandId, status, error, ...(detail !== undefined ? { detail } : {}) }
            : { commandId, status },
        ),
      );
    } catch {
      // A permanent refusal or shutdown abort: the engine work already reached its outcome.
    }
  }

  /** Build and queue a bounded report; coalesces overlapping calls into one rebuild. */
  private async reportState(): Promise<void> {
    if (this.stopped || !this.available || !this.initialized) return;
    if (this.reporting) {
      this.reportDirty = true;
      return;
    }
    this.reporting = true;
    try {
      do {
        this.reportDirty = false;
        await this.reportOnce();
      } while (this.reportDirty && !this.stopped && this.available);
    } finally {
      this.reporting = false;
    }
  }

  private async reportOnce(): Promise<void> {
    let snapshot: LocalAiSnapshot;
    try {
      snapshot = await this.manager.snapshot();
    } catch {
      return;
    }
    const sudoCredentialStored = this.sudoCredentials
      ? await this.sudoCredentials.load().then(
          (value) => value !== null,
          () => undefined,
        )
      : undefined;
    const report = buildLocalAiReport(
      this.trust.workerId,
      snapshot,
      this.now(),
      sudoCredentialStored,
    );
    if (!report) return;
    void this.lifecycle
      .run("local-ai-report", () => this.transport.report(report))
      .catch(() => undefined);
  }

  /** Stop claims, abort in-flight operations, flush delivery bounded, then close the manager. */
  close(): Promise<void> {
    this.closePromise ??= this.shutdown();
    return this.closePromise;
  }

  private async shutdown(): Promise<void> {
    this.stopped = true;
    clearInterval(this.retryInterval);
    clearInterval(this.reportInterval);
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    for (const controller of this.opControllers) controller.abort();
    const deadline = Promise.withResolvers<void>();
    const timer = setTimeout(deadline.resolve, CLOSE_TAILS_MS);
    await Promise.race([Promise.allSettled(this.tails.values()), deadline.promise]);
    clearTimeout(timer);
    await this.lifecycle.close().catch(() => undefined);
    try {
      await this.manager.close();
    } catch {
      // Engine children are stopped best-effort; shutdown must not mask the control close.
    }
  }
}
