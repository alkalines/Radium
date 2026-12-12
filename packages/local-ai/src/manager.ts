import { stat } from "node:fs/promises";

import { boundedErrorDetail, LocalAiError, localAiErrorCode } from "./errors.js";
import {
  computePreflight,
  contextRefusal,
  type PreflightInput,
  type PreflightVerdict,
} from "./preflight.js";
import { LOCAL_AI_PRESETS, type ModelPreset } from "./presets.js";
import {
  fetchBaseModelEvidence,
  resolveReference as resolveModelReference,
  selectVariant,
} from "./reference/resolve.js";
import { dockerContainerSlug } from "./engines/docker.js";
import { createEngineAdapters } from "./registry.js";
import {
  applyResidency,
  planResidency,
  type ResidencyAction,
  type ResidencyDesired,
} from "./residency.js";
import { detectStoreRoots, relocateStore } from "./store/roots.js";
import { indexEngineStores, planImport, type ImportPlan } from "./store/digest.js";
import type {
  CatalogueEntry,
  EngineAdapter,
  EngineCapabilityMatrix,
  EngineDetection,
  EngineId,
  HardwareSnapshot,
  InstallRequest,
  InstallResult,
  UninstallRequest,
  UninstallResult,
  LocalAiDeps,
  LocalImportRequest,
  ModelFacts,
  ModelInfo,
  OperationOptions,
  OperationProgress,
  PullRequest,
  RelocateRequest,
  ResolvedReference,
  ResolvedVariant,
} from "./types.js";

/**
 * The composition the Worker drives: detection and listing isolated per engine, reference
 * resolution and preflight stored as bounded recent state, lifecycle operations tracked as
 * bounded reports, residency reconciliation recorded action-by-action, local import measured
 * in added bytes, and relocation delegated to the store module. Reads (`detectAll`,
 * `listModels`, `snapshot`) never reject because one engine failed; mutating operations
 * surface fixed error codes, plus a bounded excerpt of the engine's own output when it
 * explained the failure.
 */

/** Operation kinds a report can carry. */
export type LocalAiOperationKind =
  | "pull"
  | "install"
  | "uninstall"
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
  /** Bounded, redacted excerpt of the engine's own output when the operation failed with one. */
  detail?: string[];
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
  /** Built-in serving presets offered as pull options; never listed as models until pulled. */
  presets: ModelPreset[];
  /** Pullable catalogue offerings adapters report without downloading (Hipfire's registry). */
  catalogue: CatalogueEntry[];
  /** Machine memory snapshot when the deps hardware seam produced one; absent stays unknown. */
  hardware?: HardwareSnapshot;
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

/** Catalogue entries one snapshot carries at most; mirrors the wire report bound. */
const MAX_CATALOGUE_ENTRIES = 128;
const MAX_RECENT_RESOLUTIONS = 16;
const MAX_RECENT_PREFLIGHTS = 16;
const MAX_FINISHED_OPERATIONS = 64;
const MAX_ACTION_RECORDS = 128;
/** Snapshot-time Hipfire evidence learning retries a missing model at most this often. */
const HIPFIRE_EVIDENCE_COOLDOWN_MS = 60 * 60 * 1000;
/** One whole base-checkpoint evidence attempt (all candidate repositories) never holds a pull or snapshot open longer than this. */
const HIPFIRE_EVIDENCE_ATTEMPT_TIMEOUT_MS = 20_000;

/**
 * Hub repository candidates a Hipfire model may have been converted into
 * (`hipfire-models/<stem>`), in evidence order: the store file's own stem; the stem of a
 * file-named model id; then the registry tag's family-size stem with trailing quant
 * tokens dropped (`qwen3.5:9b-mq6` → `qwen3.5-9b`). The store path is the exact file
 * stem, but listings from some builds carry none — deriving only from it left learning
 * silent on exactly those machines. Every candidate is a bounded probe: a repository
 * that does not exist (or declares no base) simply yields no evidence.
 */
function hipfireRegistryRepoCandidates(model: { modelId: string; storePath?: string }): string[] {
  const stems: string[] = [];
  const addStem = (file: string): void => {
    const base = file.split("/").at(-1) ?? "";
    const dot = base.lastIndexOf(".");
    const stem = (dot > 0 ? base.slice(0, dot) : base).trim().toLowerCase();
    if (stem !== "" && !stems.includes(stem)) stems.push(stem);
  };
  if (model.storePath !== undefined) addStem(model.storePath);
  if (model.modelId.includes(".")) addStem(model.modelId);
  const colon = model.modelId.indexOf(":");
  if (colon > 0) {
    const family = model.modelId.slice(0, colon).trim().toLowerCase();
    const tokens = model.modelId
      .slice(colon + 1)
      .toLowerCase()
      .split("-")
      .filter((token) => token !== "");
    while (tokens.length > 1 && /^(mq|hf|mfp|tq|bq|q)\d/.test(tokens[tokens.length - 1] ?? "")) {
      tokens.pop();
    }
    if (family !== "" && tokens.length > 0) {
      const stem = `${family}-${tokens.join("-")}`;
      if (!stems.includes(stem)) stems.push(stem);
    }
  }
  return stems.map((stem) => `hipfire-models/${stem}`);
}

/** The manager: owns the adapters for one Worker host and every operation they run. */
export class LocalAiManager {
  private readonly deps: ManagerDeps;
  private readonly adaptersRecord: Record<EngineId, EngineAdapter>;
  private readonly operationReports = new Map<string, OperationReport>();
  private readonly actionRecords: ResidencyActionRecord[] = [];
  private readonly recentResolutions: (ResolvedReference & { clientId?: string })[] = [];
  private readonly recentPreflights: (PreflightVerdict & { clientId?: string })[] = [];
  private readonly factsByKey = new Map<string, ModelFacts>();
  /** Last snapshot-learning attempt per facts key, so an unreachable hub is retried no sooner than the cooldown. */
  private readonly hipfireEvidenceAttempts = new Map<string, number>();
  private factsLoaded = false;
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
        const detection = await adapter.detect(signal);
        // The capability matrix rides along so reports can name which formats each backend
        // serves; a matrix failure only loses that list, never the detection itself.
        if (detection.formats === undefined) {
          try {
            detection.formats = [...adapter.capabilityMatrix().formats];
          } catch {
            // Formats stay unknown for this engine; the surface then reads availability only.
          }
        }
        detections.push(detection);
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
   * Pullable catalogue offerings from every adapter that reports one, isolated like listings:
   * an adapter without the operation, or one whose listing fails, contributes no entries and
   * never rejects the snapshot. Capped at the wire bound in adapter order.
   */
  private async catalogueEntries(signal?: AbortSignal): Promise<CatalogueEntry[]> {
    const lists = await Promise.all(
      Object.values(this.adaptersRecord).map(async (adapter) => {
        if (!adapter?.catalogue) return [];
        try {
          return await adapter.catalogue(signal);
        } catch {
          return [];
        }
      }),
    );
    return lists.flat().slice(0, MAX_CATALOGUE_ENTRIES);
  }

  /**
   * Estimate-fact identity: the container-slug form of the model id with hub-host tokens
   * stripped, so facts captured under a pull reference (`owner/repo`, `hf.co/owner/repo`) still
   * merge into a Docker-backed instance listed container-derived by slug after a Worker restart
   * (`hf-co-owner-repo`) — the form whose missing size/KV otherwise leaves its reported model
   * with no footprint basis at all. Quant/variant tokens survive slugification, so distinct
   * variants never merge.
   */
  private factsKey(engine: EngineId, modelId: string): string {
    let slug = dockerContainerSlug(modelId);
    for (;;) {
      const stripped = slug.replace(/^(?:hf-co|huggingface-co|www|https|http)-/, "");
      if (stripped === slug) break;
      slug = stripped;
    }
    return `${engine}:${slug}`;
  }

  /** Seed in-memory estimate facts from the host store once; failures degrade to session facts. */
  private async ensureFactsLoaded(): Promise<void> {
    if (this.factsLoaded) return;
    this.factsLoaded = true;
    if (!this.deps.loadModelFacts) return;
    try {
      for (const fact of await this.deps.loadModelFacts()) {
        this.factsByKey.set(this.factsKey(fact.engine, fact.modelId), fact);
      }
    } catch {
      // A broken facts store must never break reporting; estimates fall back to engine metadata.
    }
  }

  /** Fill a model's missing estimate fields from persisted facts (adapter values win). */
  private mergeFacts(model: ModelInfo): ModelInfo {
    const facts = this.factsByKey.get(this.factsKey(model.engine, model.modelId));
    if (!facts) return model;
    return {
      ...model,
      sizeBytes: model.sizeBytes ?? facts.sizeBytes,
      format: model.format ?? facts.format,
      architecture: model.architecture ?? facts.architecture,
      quantVariant: model.quantVariant ?? facts.quantVariant,
      trainedMaxContext: model.trainedMaxContext ?? facts.trainedMaxContext,
      kv: model.kv ?? (facts.kv !== undefined ? { ...facts.kv } : undefined),
      kvCacheDtype: model.kvCacheDtype ?? facts.kvCacheDtype,
    };
  }

  /**
   * Learn a daemon-reported KV mode sighted in a snapshot (a resident Hipfire model reporting
   * how it was loaded) into the persisted facts, so the model's unloaded estimates keep
   * sizing its KV at the real mode across restarts. Change-only: an unchanged mode writes
   * nothing, and a sighting with no mode yet learned never displaces a stored one.
   */
  private async learnReportedKvModes(models: ModelInfo[]): Promise<void> {
    for (const model of models) {
      if (model.kvCacheDtype === undefined) continue;
      const key = this.factsKey(model.engine, model.modelId);
      const existing = this.factsByKey.get(key);
      if (existing?.kvCacheDtype === model.kvCacheDtype) continue;
      await this.rememberFacts({
        ...(existing ?? { engine: model.engine, modelId: model.modelId }),
        kvCacheDtype: model.kvCacheDtype,
      });
    }
  }

  /**
   * Deps for an evidence fetch: the manager's own fetch, bounded by the attempt deadline
   * so a silent hub cannot hang the caller across several candidate repositories.
   */
  private evidenceDeps(deadline: AbortSignal): LocalAiDeps {
    const baseFetch = this.deps.fetch ?? fetch;
    const boundedFetch = (async (input: unknown, init?: RequestInit) => {
      return baseFetch(input as never, {
        ...init,
        signal: init?.signal ?? deadline,
      });
    }) as unknown as typeof fetch;
    return { ...this.deps, fetch: boundedFetch };
  }

  /**
   * Learn a Hipfire model's KV geometry/trained maximum from its base checkpoint's
   * published config when its facts carry none (converted registry files publish no
   * geometry of their own, so estimates would otherwise stay weights-only forever).
   * Best-effort: every failure leaves the facts untouched. Snapshot learning passes
   * `respectCooldown` so an offline Worker retries at most hourly, never per report.
   */
  private async learnHipfireEvidence(
    facts: ModelFacts,
    model: { modelId: string; storePath?: string },
    respectCooldown: boolean,
  ): Promise<ModelFacts> {
    if (facts.engine !== "hipfire" || facts.kv !== undefined) return facts;
    const repos = hipfireRegistryRepoCandidates(model);
    if (repos.length === 0) return facts;
    const key = this.factsKey(facts.engine, facts.modelId);
    const now = this.nowMs();
    if (respectCooldown) {
      const last = this.hipfireEvidenceAttempts.get(key);
      if (last !== undefined && now - last < HIPFIRE_EVIDENCE_COOLDOWN_MS) return facts;
    }
    this.hipfireEvidenceAttempts.set(key, now);
    const deps = this.evidenceDeps(AbortSignal.timeout(HIPFIRE_EVIDENCE_ATTEMPT_TIMEOUT_MS));
    for (const repo of repos) {
      const evidence = await fetchBaseModelEvidence(deps, repo).catch(() => null);
      if (evidence === null) continue;
      return {
        ...facts,
        ...(facts.trainedMaxContext === undefined && evidence.trainedMaxContext !== undefined
          ? { trainedMaxContext: evidence.trainedMaxContext }
          : {}),
        ...(evidence.kv === undefined ? {} : { kv: { ...evidence.kv } }),
      };
    }
    return facts;
  }

  /** Learn missing Hipfire evidence for reported models (cooldown-gated), persisting each success. */
  private async learnMissingHipfireEvidence(models: ModelInfo[]): Promise<void> {
    for (const model of models) {
      if (model.engine !== "hipfire") continue;
      const key = this.factsKey(model.engine, model.modelId);
      const existing = this.factsByKey.get(key);
      if (model.kv) {
        const known = existing?.kv;
        const trainedMaxContext = model.trainedMaxContext ?? existing?.trainedMaxContext;
        if (
          known?.layers !== model.kv.layers ||
          known.kvHeads !== model.kv.kvHeads ||
          known.headDim !== model.kv.headDim ||
          trainedMaxContext !== existing?.trainedMaxContext
        ) {
          await this.rememberFacts({
            ...existing,
            engine: model.engine,
            modelId: model.modelId,
            kv: { ...model.kv },
            trainedMaxContext,
          });
        }
        continue;
      }
      if (existing?.kv !== undefined) continue;
      const learned = await this.learnHipfireEvidence(
        existing ?? { engine: model.engine, modelId: model.modelId },
        model,
        true,
      );
      if (learned.kv !== undefined && learned !== existing) {
        await this.rememberFacts(learned);
      }
    }
  }

  /** Record estimate facts for a model and persist the full set through the host seam. */
  private async rememberFacts(facts: ModelFacts): Promise<void> {
    this.factsByKey.set(this.factsKey(facts.engine, facts.modelId), facts);
    if (!this.deps.saveModelFacts) return;
    try {
      await this.deps.saveModelFacts([...this.factsByKey.values()]);
    } catch {
      // Persistence is best-effort for the estimate; the pull itself already succeeded.
    }
  }

  /** Facts captured from a resolution at pull time, keyed by the engine-native model id. */
  private factsFromPull(
    engine: EngineId,
    model: ModelInfo,
    resolution: ResolvedReference,
    variant: ResolvedVariant | null,
  ): ModelFacts {
    const facts: ModelFacts = { engine, modelId: model.modelId };
    const sizeBytes = model.sizeBytes ?? variant?.sizeBytes;
    if (sizeBytes !== undefined) facts.sizeBytes = sizeBytes;
    const format = model.format ?? variant?.format ?? resolution.format;
    if (format !== undefined) facts.format = format;
    const architecture = model.architecture ?? resolution.architecture;
    if (architecture !== undefined) facts.architecture = architecture;
    const quantVariant = model.quantVariant ?? variant?.label;
    if (quantVariant !== undefined) facts.quantVariant = quantVariant;
    const trainedMaxContext = model.trainedMaxContext ?? resolution.trainedMaxContext;
    if (trainedMaxContext !== undefined) facts.trainedMaxContext = trainedMaxContext;
    const kv = model.kv ?? resolution.kv;
    if (kv !== undefined) facts.kv = { ...kv };
    if (model.kvCacheDtype !== undefined) facts.kvCacheDtype = model.kvCacheDtype;
    return facts;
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
    await this.ensureFactsLoaded();
    const [engines, listed, catalogue, hardware] = await Promise.all([
      this.detectAll(opts?.signal),
      this.listModels(undefined, opts?.signal),
      this.catalogueEntries(opts?.signal),
      this.deps.hardware ? this.deps.hardware().catch(() => null) : Promise.resolve(null),
    ]);
    // Models pulled before base-checkpoint evidence learning existed (or whose learning
    // failed then) learn it here — cooldown-gated, persisted, and merged below, so the
    // same snapshot already sizes from the learned geometry.
    await this.learnMissingHipfireEvidence(listed).catch(() => undefined);
    const models = listed.map((model) => this.mergeFacts(model));
    await this.learnReportedKvModes(models).catch(() => undefined);
    const hasHardware =
      hardware !== null &&
      (hardware.vramBytes !== undefined ||
        hardware.freeRamBytes !== undefined ||
        hardware.totalRamBytes !== undefined ||
        hardware.diskFreeBytes !== undefined ||
        (hardware.devices !== undefined && hardware.devices.length > 0));
    return {
      engines,
      models,
      presets: [...LOCAL_AI_PRESETS],
      catalogue,
      ...(hasHardware ? { hardware: hardware ?? undefined } : {}),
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
   * Import identical weights already indexed on this machine into the pull's target engine
   * instead of downloading them again: the digest index plans the import (bind-mount for
   * vLLM/custom-image, packaging/copy for the store-owning engines) and the target adapter's
   * native `importLocal` executes it. Any miss — no digest evidence, no located copy, the copy
   * already in the target engine, an unreadable store — returns `undefined` and the caller
   * falls back to the ordinary pull, so importing can never fail a pull that downloading
   * would have completed. An aborted signal is the one failure that propagates.
   */
  private async tryLocalImport(
    req: PullRequest & { clientId?: string; engine: EngineId },
    variant: ResolvedVariant | null,
  ): Promise<ModelInfo | undefined> {
    try {
      const adapter = this.adapter(req.engine);
      if (!adapter.importLocal || variant?.digest === undefined) return undefined;
      const roots = await detectStoreRoots(this.adaptersRecord, req.signal);
      if (roots.every((root) => root.root === undefined)) return undefined;
      const index = await indexEngineStores({
        adapters: this.adaptersRecord,
        roots,
        signal: req.signal,
      });
      const plan = await planImport(index, {
        digest: variant.digest,
        targetEngine: req.engine,
        sourceFormat: variant.format,
      });
      if (!plan.found || plan.sourcePath === undefined || plan.sourceEngine === req.engine) {
        return undefined;
      }
      const stats = await stat(plan.sourcePath).catch(() => undefined);
      if (stats === undefined) return undefined;
      return await adapter.importLocal({
        ...(stats.isDirectory() ? { sourceDir: plan.sourcePath } : { sourceFile: plan.sourcePath }),
        digest: variant.digest,
        modelId: req.reference,
        signal: req.signal,
      });
    } catch {
      if (req.signal?.aborted) throw new LocalAiError("LOCAL_AI_FAILED");
      return undefined;
    }
  }

  /**
   * Pull the chosen variant into an engine. The reference is always resolved first (no
   * weights move during resolution): a named variant the resolution does not offer refuses
   * with `LOCAL_AI_VARIANT_MISSING` before the adapter is touched, and a context beyond the
   * trained maximum without the experimental acknowledgement refuses with
   * `LOCAL_AI_UNSUPPORTED`. Identical weights already indexed on this machine are imported
   * locally first (`tryLocalImport`); only a miss downloads. Resolution failures propagate
   * their fixed code.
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
      const variant = selectVariant(resolution, req.variant);
      const imported = await this.tryLocalImport(req, variant);
      if (imported === undefined) {
        // A resolved format the target backend's matrix does not serve refuses before any
        // download or engine exec (Hipfire pulls only its registry MQ models, never a hub
        // GGUF): the alternative is a doomed pull reported as a network failure. Custom-image
        // is exempt — its matrix names declaration serving, while its pull downloads whatever
        // weights the declaration's image consumes.
        const format = variant?.format ?? resolution.format;
        if (format !== undefined && req.engine !== "custom-image") {
          let formats: readonly string[] = [];
          try {
            formats = this.adapter(req.engine).capabilityMatrix().formats;
          } catch {
            // A matrix that cannot be read gates nothing; the adapter's own refusal stands.
          }
          if (formats.length > 0 && !formats.includes(format)) {
            throw new LocalAiError("LOCAL_AI_UNSUPPORTED", [
              `${req.engine} cannot serve ${format} models — choose a backend that serves this format`,
            ]);
          }
        }
      }
      const model = imported ?? (await this.adapter(req.engine).pull(forwarded));
      await this.ensureFactsLoaded();
      const pulledFacts = this.factsFromPull(req.engine, model, resolution, variant);
      // A Hipfire registry pull resolves as a bare engine tag (no config evidence);
      // learn the geometry from the base checkpoint the converted file was made from.
      const facts = await this.learnHipfireEvidence(pulledFacts, model, false);
      await this.rememberFacts(facts);
      return this.mergeFacts(model);
    });
  }

  /**
   * Install an engine (binary present / runtime image pulled) as a tracked operation. Adapters
   * without an install operation, and steps that need instructions instead, fail with their
   * fixed code (`LOCAL_AI_UNSUPPORTED` / `LOCAL_AI_SUDO_REQUIRED`) after any unprivileged
   * progress — the outcome is reported state, never a faked readiness.
   */
  async install(
    engine: EngineId,
    req: InstallRequest & { clientId?: string },
  ): Promise<InstallResult> {
    return this.track("install", req.clientId, engine, req.modelId, async (report) => {
      const adapter = this.adapter(engine);
      if (!adapter.install) throw new LocalAiError("LOCAL_AI_UNSUPPORTED");
      const { clientId: _clientId, ...request } = req;
      return adapter.install({
        ...request,
        onProgress: (progress) => {
          this.applyProgress(report, progress);
          request.onProgress?.(progress);
        },
      });
    });
  }

  /**
   * Load a model, reconciling residency budgets first so an evictable idle model frees its
   * place (recorded as evicted); the explicit load itself is recorded as `loaded`/`on-demand`.
   */
  /**
   * Uninstall an engine's own install (runtime image or user-space binary) as a tracked
   * operation. Adapters without an uninstall operation fail `LOCAL_AI_UNSUPPORTED`; model
   * weights are never touched here, except a built-in preset's own cached weights, which the
   * custom adapter's uninstall deletes as part of deleting the preset.
   */
  async uninstall(
    engine: EngineId,
    req: UninstallRequest & { clientId?: string },
  ): Promise<UninstallResult> {
    return this.track("uninstall", req.clientId, engine, req.modelId, async (report) => {
      const adapter = this.adapter(engine);
      if (!adapter.uninstall) throw new LocalAiError("LOCAL_AI_UNSUPPORTED");
      const { clientId: _clientId, ...request } = req;
      return adapter.uninstall({
        ...request,
        onProgress: (progress) => {
          this.applyProgress(report, progress);
          request.onProgress?.(progress);
        },
      });
    });
  }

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
      // The pre-load reconcile counted only the residents before this load; reconciling
      // again bounds the now-resident set by the budget. Best-effort: the load succeeded.
      await this.reconcile(opts?.signal).catch(() => undefined);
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
      const started = await this.adapter(engine).start(modelId, {
        ...options,
        onProgress: (progress) => {
          this.applyProgress(report, progress);
          options.onProgress?.(progress);
        },
      });
      // Starting a model makes it resident like a load, so it counts against the budget
      // too; a daemon-only start (no model) adds no resident. Best-effort, as in load:
      // the start already succeeded, so a failed reconcile must not report it failed.
      if (modelId !== undefined) {
        await this.reconcile(opts?.signal).catch(() => undefined);
      }
      return started;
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

  /**
   * Delete earlier failed reports this success supersedes: the same kind and target retried to
   * success, or — for an engine-wide success with no model target (an install) — that engine's
   * sudo/unavailable failures, which the fix in hand has just remedied. Unrelated failures on
   * other targets stay, so a fixed issue leaves the surface without hiding a different one.
   */
  private clearSupersededFailures(succeeded: OperationReport): void {
    if (succeeded.engine === undefined) return;
    for (const [id, op] of this.operationReports) {
      if (op === succeeded || op.state !== "failed" || op.engine !== succeeded.engine) continue;
      const sameTarget = op.kind === succeeded.kind && op.modelId === succeeded.modelId;
      const engineFix =
        succeeded.modelId === undefined &&
        (op.errorCode === "LOCAL_AI_SUDO_REQUIRED" ||
          op.errorCode === "LOCAL_AI_ENGINE_UNAVAILABLE");
      if (sameTarget || engineFix) this.operationReports.delete(id);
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
      this.clearSupersededFailures(report);
      this.pruneOperations();
      return result;
    } catch (error) {
      report.state = "failed";
      const code = localAiErrorCode(error);
      report.errorCode = code;
      // The engine's bounded excerpt rides beside the code; an unexpected throw contributes
      // its one-line message so e.g. a spawn failure does not read as a generic engine failure.
      const detail =
        error instanceof LocalAiError
          ? error.detail
          : boundedErrorDetail([error instanceof Error ? error.message : String(error)]);
      if (detail !== undefined && detail.length > 0) report.detail = detail;
      this.pruneOperations();
      throw error instanceof LocalAiError ? error : new LocalAiError(code, detail);
    }
  }
}
