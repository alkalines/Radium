import { LocalAiError, localAiErrorCode } from "./errors.js";
import {
  computePreflight,
  contextRefusal,
  type PreflightInput,
  type PreflightVerdict,
} from "./preflight.js";
import { resolveReference as resolveModelReference, selectVariant } from "./reference/resolve.js";
import { createEngineAdapters } from "./registry.js";
import {
  applyResidency,
  planResidency,
  type ResidencyAction,
  type ResidencyDesired,
} from "./residency.js";
import { relocateStore } from "./store/roots.js";
import type { ImportPlan } from "./store/digest.js";
import type {
  EngineAdapter,
  EngineCapabilityMatrix,
  EngineDetection,
  EngineId,
  LocalAiDeps,
  LocalImportRequest,
  ModelInfo,
  OperationOptions,
  OperationProgress,
  PullRequest,
  RelocateRequest,
  ResolvedReference,
} from "./types.js";

/**
 * The composition the Worker drives: detection and listing isolated per engine, reference
 * resolution and preflight stored as bounded recent state, lifecycle operations tracked as
 * bounded reports, residency reconciliation recorded action-by-action, local import measured
 * in added bytes, and relocation delegated to the store module. Reads (`detectAll`,
 * `listModels`, `snapshot`) never reject because one engine failed; mutating operations
 * surface fixed error codes only.
 */

/** Operation kinds a report can carry. */
export type LocalAiOperationKind =
  | "pull"
  | "load"
  | "unload"
  | "remove"
  | "start"
  | "stop"
  | "relocate"
  | "import";

/** One tracked operation, keyed by the signed command's client id or a locally generated id. */
export interface OperationReport {
  clientId: string;
  kind: string;
  engine?: EngineId;
  modelId?: string;
  state: "pending" | "running" | "succeeded" | "failed";
  progressPercent?: number;
  errorCode?: string;
}

/** One automatic residency action the manager actually performed, with its timestamp. */
export interface ResidencyActionRecord {
  engine: EngineId;
  modelId: string;
  action: "loaded" | "unloaded" | "evicted";
  reason?: "idle-ttl" | "budget" | "on-demand";
  at: number;
}

/** The bounded snapshot a Worker report is built from. */
export interface LocalAiSnapshot {
  engines: EngineDetection[];
  models: ModelInfo[];
  operations: OperationReport[];
  actions: ResidencyActionRecord[];
  resolutions: (ResolvedReference & { clientId?: string })[];
  preflights: (PreflightVerdict & { clientId?: string })[];
}

/** Manager dependencies: the shared adapter deps plus an optional prebuilt adapter record. */
export interface ManagerDeps extends LocalAiDeps {
  adapters?: Record<EngineId, EngineAdapter>;
}

/** Lifecycle options plus the signed command's client id for operation reporting. */
export interface ManagerOperationOptions extends OperationOptions {
  clientId?: string;
}

/**
 * Preflight input with the matrices/detections optional: when absent (or empty) the manager
 * fills them from the adapters and a fresh `detectAll()`, hardware from `deps.hardware`, and
 * disk-free bytes from `deps.diskFree` at the target root — a preflight never blocks on
 * unknown hardware.
 */
export interface ManagerPreflightInput extends Omit<PreflightInput, "engines" | "detections"> {
  engines?: EngineCapabilityMatrix[];
  detections?: EngineDetection[];
  clientId?: string;
}

/** Result of a local import: the imported model and the bytes its store actually added. */
export interface LocalImportResult {
  model: ModelInfo;
  addedBytes: number;
}

const MAX_RECENT_RESOLUTIONS = 16;
const MAX_RECENT_PREFLIGHTS = 16;
const MAX_FINISHED_OPERATIONS = 64;
const MAX_ACTION_RECORDS = 128;

/** The manager: owns the adapters for one Worker host and every operation they run. */
export class LocalAiManager {
  private readonly deps: ManagerDeps;
  private readonly adaptersRecord: Record<EngineId, EngineAdapter>;
  private readonly operationReports = new Map<string, OperationReport>();
  private readonly actionRecords: ResidencyActionRecord[] = [];
  private readonly recentResolutions: (ResolvedReference & { clientId?: string })[] = [];
  private readonly recentPreflights: (PreflightVerdict & { clientId?: string })[] = [];
  private desiredResidency: ResidencyDesired | undefined;
  private operationCounter = 0;
  private closePromise: Promise<void> | undefined;

  constructor(deps: ManagerDeps) {
    this.deps = deps;
    this.adaptersRecord = deps.adapters ?? createEngineAdapters(deps);
  }

  /** The adapter for an engine; a missing one is an engine-unavailable fixed code. */
  adapter(engine: EngineId): EngineAdapter {
    const adapter = this.adaptersRecord[engine];
    if (!adapter) throw new LocalAiError("LOCAL_AI_ENGINE_UNAVAILABLE");
    return adapter;
  }

  /** Detect every engine, isolated: one throwing adapter reports unavailable, never rejects. */
  async detectAll(signal?: AbortSignal): Promise<EngineDetection[]> {
    const detections: EngineDetection[] = [];
    for (const [key, adapter] of Object.entries(this.adaptersRecord)) {
      if (!adapter) continue;
      try {
        detections.push(await adapter.detect(signal));
      } catch {
        detections.push({ engine: key as EngineId, available: false, reason: "engine-error" });
      }
    }
    return detections;
  }

  /** List models from one engine or all, isolated: an engine failure contributes no models. */
  async listModels(engine?: EngineId, signal?: AbortSignal): Promise<ModelInfo[]> {
    if (engine) {
      try {
        return await this.adapter(engine).list(signal);
      } catch {
        return [];
      }
    }
    const lists = await Promise.all(
      Object.values(this.adaptersRecord).map(async (adapter) => {
        if (!adapter) return [];
        try {
          return await adapter.list(signal);
        } catch {
          return [];
        }
      }),
    );
    return lists.flat();
  }

  /**
   * A read-only snapshot: detections, merged models, operation reports, recorded automatic
   * actions, and the bounded recent resolutions/preflights. When `opts.residency` is supplied
   * it becomes the stored desired residency and reconciliation runs first (best-effort: a
   * failed automatic action is simply not recorded, and the snapshot still reports); without
   * it, snapshot never mutates — call {@link reconcile} explicitly with a stored desire.
   */
  async snapshot(opts?: {
    residency?: ResidencyDesired;
    signal?: AbortSignal;
  }): Promise<LocalAiSnapshot> {
    if (opts?.residency) {
      this.setResidencyDesired(opts.residency);
      await this.reconcile(opts.signal).catch(() => undefined);
    }
    const [engines, models] = await Promise.all([
      this.detectAll(opts?.signal),
      this.listModels(undefined, opts?.signal),
    ]);
    return {
      engines,
      models,
      operations: this.operations(),
      actions: this.actionRecords.map((record) => ({ ...record })),
      resolutions: this.recentResolutions.map((resolution) => ({ ...resolution })),
      preflights: this.recentPreflights.map((verdict) => ({ ...verdict })),
    };
  }

  /** Store the desired residency (defensively copied) for later reconciliation. */
  setResidencyDesired(desired: ResidencyDesired): void {
    this.desiredResidency = {
      perModel: new Map(desired.perModel),
      budgets: new Map(desired.budgets),
    };
  }

  /**
   * Reconcile stored desired residency against current reported models: plan, apply through
   * engine-native unload, and record what actually happened (unsupported actions are not
   * recorded as if they happened). Returns the records created by this pass.
   */
  async reconcile(signal?: AbortSignal): Promise<ResidencyActionRecord[]> {
    if (!this.desiredResidency) return [];
    const models = await this.listModels(undefined, signal);
    const at = this.nowMs();
    const planned = planResidency({ models, desired: this.desiredResidency, now: at });
    const { applied } = await applyResidency(this.adaptersRecord, planned, signal);
    const records = applied.map((action: ResidencyAction) => ({ ...action, at }));
    this.actionRecords.push(...records);
    if (this.actionRecords.length > MAX_ACTION_RECORDS) {
      this.actionRecords.splice(0, this.actionRecords.length - MAX_ACTION_RECORDS);
    }
    return records;
  }

  /**
   * Pull the chosen variant into an engine. The reference is always resolved first (no
   * weights move during resolution): a named variant the resolution does not offer refuses
   * with `LOCAL_AI_VARIANT_MISSING` before the adapter is touched, and a context beyond the
   * trained maximum without the experimental acknowledgement refuses with
   * `LOCAL_AI_UNSUPPORTED`. Resolution failures propagate their fixed code.
   */
  async pull(req: PullRequest & { clientId?: string; engine: EngineId }): Promise<ModelInfo> {
    return this.track("pull", req.clientId, req.engine, undefined, async (report) => {
      const resolution = await this.resolveReference(req.reference, req.clientId);
      if (req.variant !== undefined && selectVariant(resolution, req.variant) === null) {
        throw new LocalAiError("LOCAL_AI_VARIANT_MISSING");
      }
      if (contextRefusal(resolution, req.contextLength, req.experimentalContext) !== null) {
        throw new LocalAiError("LOCAL_AI_UNSUPPORTED");
      }
      const { clientId: _clientId, engine: _engine, ...pullRequest } = req;
      const forwarded: PullRequest = {
        ...pullRequest,
        onProgress: (progress) => {
          this.applyProgress(report, progress);
          pullRequest.onProgress?.(progress);
        },
      };
      return this.adapter(req.engine).pull(forwarded);
    });
  }

  /**
   * Load a model, reconciling residency budgets first so an evictable idle model frees its
   * place (recorded as evicted); the explicit load itself is recorded as `loaded`/`on-demand`.
   */
  async load(
    engine: EngineId,
    modelId: string,
    opts?: ManagerOperationOptions,
  ): Promise<ModelInfo> {
    return this.track("load", opts?.clientId, engine, modelId, async (report) => {
      await this.reconcile(opts?.signal);
      const { clientId: _clientId, ...options } = opts ?? {};
      const model = await this.adapter(engine).load(modelId, {
        ...options,
        onProgress: (progress) => {
          this.applyProgress(report, progress);
          options.onProgress?.(progress);
        },
      });
      this.recordAction({ engine, modelId, action: "loaded", reason: "on-demand" });
      return model;
    });
  }

  /** Unload a model through its adapter's native mechanism (or honest unsupported). */
  async unload(
    engine: EngineId,
    modelId: string,
    opts?: ManagerOperationOptions,
  ): Promise<ModelInfo> {
    return this.track("unload", opts?.clientId, engine, modelId, async (report) => {
      const { clientId: _clientId, ...options } = opts ?? {};
      return this.adapter(engine).unload(modelId, {
        ...options,
        onProgress: (progress) => {
          this.applyProgress(report, progress);
          options.onProgress?.(progress);
        },
      });
    });
  }

  /** Remove a model from its engine. */
  async remove(engine: EngineId, modelId: string, opts?: ManagerOperationOptions): Promise<void> {
    return this.track("remove", opts?.clientId, engine, modelId, async (report) => {
      const { clientId: _clientId, ...options } = opts ?? {};
      await this.adapter(engine).remove(modelId, {
        ...options,
        onProgress: (progress) => {
          this.applyProgress(report, progress);
          options.onProgress?.(progress);
        },
      });
    });
  }

  /** Start serving: a model where the engine has one, else the engine daemon itself. */
  async start(
    engine: EngineId,
    modelId?: string,
    opts?: ManagerOperationOptions,
  ): Promise<ModelInfo | null> {
    return this.track("start", opts?.clientId, engine, modelId, async (report) => {
      const { clientId: _clientId, ...options } = opts ?? {};
      return this.adapter(engine).start(modelId, {
        ...options,
        onProgress: (progress) => {
          this.applyProgress(report, progress);
          options.onProgress?.(progress);
        },
      });
    });
  }

  /** Stop a model (or an engine daemon) through its adapter. */
  async stop(
    engine: EngineId,
    modelId?: string,
    opts?: ManagerOperationOptions,
  ): Promise<ModelInfo | null> {
    return this.track("stop", opts?.clientId, engine, modelId, async (report) => {
      const { clientId: _clientId, ...options } = opts ?? {};
      return this.adapter(engine).stop(modelId, {
        ...options,
        onProgress: (progress) => {
          this.applyProgress(report, progress);
          options.onProgress?.(progress);
        },
      });
    });
  }

  /**
   * Resolve a reference without downloading weights, storing it as bounded recent state
   * (latest per client id, cap 16) for snapshots and preflight flows.
   */
  async resolveReference(reference: string, clientId?: string): Promise<ResolvedReference> {
    const resolution = await resolveModelReference(reference, this.deps).catch((error: unknown) => {
      throw error instanceof LocalAiError ? error : new LocalAiError(localAiErrorCode(error));
    });
    if (clientId !== undefined) {
      for (let i = this.recentResolutions.length - 1; i >= 0; i--) {
        if (this.recentResolutions[i]?.clientId === clientId) {
          this.recentResolutions.splice(i, 1);
        }
      }
    }
    this.recentResolutions.push(clientId === undefined ? resolution : { ...resolution, clientId });
    if (this.recentResolutions.length > MAX_RECENT_RESOLUTIONS) {
      this.recentResolutions.splice(0, this.recentResolutions.length - MAX_RECENT_RESOLUTIONS);
    }
    return resolution;
  }

  /**
   * Compute a preflight verdict, filling detections, capability matrices, hardware, and
   * target-root free space from the adapters/deps when the caller did not supply them, and
   * storing the verdict as bounded recent state (latest per client id, cap 16).
   */
  async preflight(input: ManagerPreflightInput): Promise<PreflightVerdict> {
    const { clientId, ...rest } = input;
    const detections =
      rest.detections && rest.detections.length > 0 ? rest.detections : await this.detectAll();
    let engines = rest.engines && rest.engines.length > 0 ? rest.engines : undefined;
    if (!engines) {
      engines = [];
      for (const adapter of Object.values(this.adaptersRecord)) {
        if (!adapter) continue;
        try {
          engines.push(adapter.capabilityMatrix());
        } catch {
          // A matrix that cannot be read simply does not route formats in this verdict.
        }
      }
    }
    let hardware = rest.hardware;
    if (hardware === undefined && this.deps.hardware) {
      hardware = await this.deps.hardware().catch(() => null);
    }
    const diskFreeBytes =
      rest.diskFreeBytes ??
      (rest.storeRoot && this.deps.diskFree
        ? await this.deps.diskFree(rest.storeRoot).catch(() => undefined)
        : undefined);
    const verdict = computePreflight({ ...rest, engines, detections, hardware, diskFreeBytes });
    if (clientId !== undefined) {
      for (let i = this.recentPreflights.length - 1; i >= 0; i--) {
        if (this.recentPreflights[i]?.clientId === clientId) this.recentPreflights.splice(i, 1);
      }
    }
    this.recentPreflights.push(clientId === undefined ? verdict : { ...verdict, clientId });
    if (this.recentPreflights.length > MAX_RECENT_PREFLIGHTS) {
      this.recentPreflights.splice(0, this.recentPreflights.length - MAX_RECENT_PREFLIGHTS);
    }
    return verdict;
  }

  /**
   * Import already-indexed local weights into an engine without downloading. Added bytes are
   * measured from the adapter's reported store bytes before/after the import; the planned
   * figure (or the model's size) is only the fallback when the engine reports no bytes.
   * An adapter with no native import reports `LOCAL_AI_UNSUPPORTED`.
   */
  async importLocal(
    engine: EngineId,
    req: LocalImportRequest & { plan?: ImportPlan; clientId?: string },
  ): Promise<LocalImportResult> {
    return this.track("import", req.clientId, engine, req.modelId, async () => {
      const adapter = this.adapter(engine);
      if (!adapter.importLocal) throw new LocalAiError("LOCAL_AI_UNSUPPORTED");
      const before = await adapter.storeRoot(req.signal).catch(() => undefined);
      const model = await adapter.importLocal({
        sourceFile: req.sourceFile,
        sourceDir: req.sourceDir,
        digest: req.digest,
        modelId: req.modelId,
        signal: req.signal,
      });
      const after = await adapter.storeRoot(req.signal).catch(() => undefined);
      let addedBytes: number;
      if (before?.bytesUsed !== undefined && after?.bytesUsed !== undefined) {
        addedBytes = Math.max(0, after.bytesUsed - before.bytesUsed);
      } else {
        addedBytes = req.plan?.addedBytes ?? model.sizeBytes ?? 0;
      }
      return { model, addedBytes };
    });
  }

  /** Relocate a store root through the store module (stop → move → verify → roll back). */
  async relocate(req: RelocateRequest & { clientId?: string }): Promise<void> {
    await this.track("relocate", req.clientId, req.engine, req.modelId, async (report) => {
      const { clientId: _clientId, ...request } = req;
      await relocateStore(this.adaptersRecord, this.deps, {
        ...request,
        onProgress: (progress) => {
          this.applyProgress(report, progress);
          request.onProgress?.(progress);
        },
      });
    });
  }

  /** Current operation reports (copies), oldest first. */
  operations(): OperationReport[] {
    return [...this.operationReports.values()].map((report) => ({ ...report }));
  }

  /** Close every distinct adapter once; further calls are no-ops returning the same promise. */
  close(): Promise<void> {
    this.closePromise ??= (async () => {
      const distinct = [...new Set(Object.values(this.adaptersRecord).filter(Boolean))];
      await Promise.allSettled(distinct.map((adapter) => adapter.close()));
    })();
    return this.closePromise;
  }

  private nowMs(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private recordAction(action: Omit<ResidencyActionRecord, "at">): void {
    this.actionRecords.push({ ...action, at: this.nowMs() });
    if (this.actionRecords.length > MAX_ACTION_RECORDS) {
      this.actionRecords.splice(0, this.actionRecords.length - MAX_ACTION_RECORDS);
    }
  }

  private applyProgress(report: OperationReport, progress: OperationProgress): void {
    report.state = progress.state;
    if (progress.progressPercent !== undefined) {
      report.progressPercent = progress.progressPercent;
    }
  }

  /** Prune the oldest finished reports beyond the bound; running reports are never pruned. */
  private pruneOperations(): void {
    const finished = [...this.operationReports.entries()].filter(
      ([, report]) => report.state === "succeeded" || report.state === "failed",
    );
    const excess = finished.length - MAX_FINISHED_OPERATIONS;
    for (let i = 0; i < excess; i++) {
      const oldest = finished[i];
      if (oldest) this.operationReports.delete(oldest[0]);
    }
  }

  /**
   * Run one tracked operation: pending → running → succeeded/failed with the fixed error
   * code, under the signed command's client id or a locally generated `op-<n>-<now>` id.
   */
  private async track<T>(
    kind: LocalAiOperationKind,
    clientId: string | undefined,
    engine: EngineId | undefined,
    modelId: string | undefined,
    run: (report: OperationReport) => Promise<T>,
  ): Promise<T> {
    this.operationCounter += 1;
    const id = clientId ?? `op-${this.operationCounter}-${this.nowMs()}`;
    const report: OperationReport = { clientId: id, kind, engine, modelId, state: "pending" };
    this.operationReports.set(id, report);
    this.pruneOperations();
    report.state = "running";
    try {
      const result = await run(report);
      report.state = "succeeded";
      if (
        typeof result === "object" &&
        result !== null &&
        "modelId" in result &&
        typeof result.modelId === "string" &&
        report.modelId === undefined
      ) {
        report.modelId = result.modelId;
      }
      this.pruneOperations();
      return result;
    } catch (error) {
      report.state = "failed";
      const code = localAiErrorCode(error);
      report.errorCode = code;
      this.pruneOperations();
      throw error instanceof LocalAiError ? error : new LocalAiError(code);
    }
  }
}
