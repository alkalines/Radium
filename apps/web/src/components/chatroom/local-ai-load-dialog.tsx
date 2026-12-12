import { useRef, useState, type ReactNode } from "react";

import type { LocalAiEngineReport, LocalAiModelReport } from "contracts/local-ai/contract";
import type { LocalAiEngine, LocalAiTuningProfile } from "contracts/local-ai/profiles";
import { cn } from "@/lib/utils";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Tag } from "@/components/harness/group-list";
import {
  candidateFitText,
  effectiveModelFacts,
  engineDisplayName,
  engineLoadCandidates,
  modelStatus,
  type EngineLoadCandidate,
  type LocalAiHardwareFigures,
} from "./local-ai-preflight";
import { LocalAiFitMeter } from "./local-ai-meter";
import { LocalAiModelConfig, type LocalAiConfigDraft } from "./local-ai-model-config";

/** One Review-step summary entry; `mono` renders Machine text (ids, images). */
interface SummaryLine {
  label: string;
  value: string;
  mono?: boolean;
}

/** The Review step's plain summary of a draft profile: only what the owner actually chose. */
function summaryLines(profile: LocalAiTuningProfile): SummaryLine[] {
  const lines: SummaryLine[] = [{ label: "Engine", value: engineDisplayName(profile.engine) }];
  if (profile.contextLength !== undefined) {
    lines.push({
      label: "Context",
      value: `${profile.contextLength.toLocaleString("en-US")} tokens`,
    });
  }
  if (profile.kvCacheDtype) lines.push({ label: "KV cache", value: profile.kvCacheDtype });
  if (profile.engine === "vllm-docker") {
    if (profile.tensorParallelSize !== undefined && profile.tensorParallelSize > 1) {
      lines.push({
        label: "Distribution",
        value: `Tensor parallel across ${profile.tensorParallelSize} GPUs`,
      });
    }
    if (profile.pipelineParallelSize !== undefined && profile.pipelineParallelSize > 1) {
      lines.push({
        label: "Distribution",
        value: `Pipeline parallel across ${profile.pipelineParallelSize} GPUs`,
      });
    }
    if (profile.gpuMemoryUtilization !== undefined) {
      lines.push({
        label: "GPU memory",
        value: `${Math.round(profile.gpuMemoryUtilization * 100)}% per GPU`,
      });
    }
    if (profile.maxNumSeqs !== undefined) {
      lines.push({
        label: "Concurrent requests",
        value: `Up to ${profile.maxNumSeqs} at once`,
      });
    }
    if (profile.trustRemoteCode === true) {
      lines.push({ label: "Trust remote code", value: "Custom code allowed" });
    }
    if (profile.enforceEager === true) {
      lines.push({ label: "Enforce eager", value: "On — no compiled graphs" });
    }
    if (profile.reasoningParser) {
      lines.push({ label: "Reasoning parser", value: profile.reasoningParser, mono: true });
    }
    if (profile.toolCallParser) {
      lines.push({ label: "Tool call parser", value: profile.toolCallParser, mono: true });
    }
    if (profile.disableExtensibleKvCache === false) {
      lines.push({ label: "Extensible KV cache", value: "Enabled (growable)" });
    }
    if (profile.image) lines.push({ label: "Image", value: profile.image, mono: true });
  }
  if (profile.engine === "ollama" && profile.keepAlive) {
    lines.push({ label: "Keep alive", value: profile.keepAlive, mono: true });
  }
  if (profile.engine === "hipfire" && profile.idleTimeoutSeconds !== undefined) {
    lines.push({
      label: "Idle unload",
      value:
        profile.idleTimeoutSeconds === 0
          ? "Never (0s)"
          : `After ${profile.idleTimeoutSeconds.toLocaleString("en-US")}s idle`,
    });
  }
  if (profile.residency) {
    lines.push({
      label: "Residency",
      value:
        profile.residency.mode === "manual"
          ? "Manual (pinned)"
          : `On-demand${profile.residency.idleTtlSeconds !== undefined ? `, idle unload after ${profile.residency.idleTtlSeconds}s` : ""}`,
    });
  }
  return lines;
}

/** Whether a reported instance is already on its way somewhere (its selector row is disabled). */
function instanceInFlight(model: LocalAiModelReport | undefined): boolean {
  return (
    model?.state === "pulling" ||
    model?.state === "starting" ||
    model?.state === "stopping" ||
    model?.state === "removing"
  );
}

/**
 * Load-time configuration for one model (or, in unload mode, the engine selector alone with
 * a per-backend Unload), as a two-step wizard in the shape LM Studio uses:
 * Configure (engine selector first when several backends can serve these weights — each row
 * naming its state and VRAM fit — then context, KV dtype, GPU distribution, and the live fit,
 * starting from the chosen backend's saved settings of its last load, secondary knobs under
 * Advanced Options) then Review (the draft choices, the live fit headline, its VRAM meter, and
 * the estimate breakdown, named before anything queues). Confirming in load mode saves the
 * profile first and queues the load only after that save succeeds — commands to one engine
 * serialize on the Worker and load reads the stored profile, so the order holds — while Default
 * loads mode saves only, for the next (re)start. An importable backend imports the existing
 * local weights first (queued between the save and the load, likewise serialized). The form
 * stays mounted across steps so Back preserves edits; switching engines remounts it for that
 * backend's own fields and saved profile.
 */
export function LocalAiLoadDialog({
  mode,
  workerName,
  model,
  group,
  engines,
  allModels,
  engineReport,
  hardware,
  profileFor,
  disabled,
  onSaveConfig,
  onQueueLoad,
  onQueuePull,
  onOpenChange,
}: {
  mode: "load" | "configure" | "unload";
  workerName: string;
  model: LocalAiModelReport;
  /** Every folded instance of these weights; with `engines`, enables the engine selector. */
  group?: readonly LocalAiModelReport[];
  engines?: readonly LocalAiEngineReport[];
  allModels?: readonly LocalAiModelReport[];
  engineReport?: LocalAiEngineReport;
  hardware?: LocalAiHardwareFigures;
  /** The saved profile for one (engine, model), per the panel's profile store. */
  profileFor: (
    engine: LocalAiEngine,
    modelId: string | undefined,
  ) => LocalAiTuningProfile | undefined;
  disabled?: boolean;
  /** Save a profile for this (engine, model); resolves an inline error message or `null`. */
  onSaveConfig: (
    engine: LocalAiEngine,
    modelId: string | undefined,
    profile: LocalAiTuningProfile,
  ) => Promise<string | null>;
  /** Queue the load/start (or unload, for a loaded instance) for this model; resolves acceptance. */
  onQueueLoad: (model: LocalAiModelReport, engineReport?: LocalAiEngineReport) => Promise<boolean>;
  /** Queue the pull that imports existing local weights on an importable backend. */
  onQueuePull?: (
    engineReport: LocalAiEngineReport,
    reference: string,
    source: LocalAiModelReport,
  ) => Promise<boolean>;
  onOpenChange: (open: boolean) => void;
}) {
  const title = model.name ?? model.modelId;
  const [step, setStep] = useState<0 | 1>(0);
  const submitRef = useRef<(() => void) | null>(null);
  const [draft, setDraft] = useState<LocalAiConfigDraft | null>(null);
  const draftKeyRef = useRef("");

  function handleDraftChange(next: LocalAiConfigDraft) {
    const key = JSON.stringify([next.profile, next.fit, next.error]);
    if (key === draftKeyRef.current) return;
    draftKeyRef.current = key;
    setDraft(next);
  }

  // The engine selector's candidates: every backend that can serve these weights (present
  // here, importable, or missing with its reason). Without a group the dialog is single-engine
  // (Default loads…), and the selector never renders.
  const candidates: EngineLoadCandidate[] =
    mode !== "configure" && group !== undefined && engines !== undefined
      ? engineLoadCandidates(model, group, engines, allModels ?? group)
      : [
          {
            engine: model.engine,
            engineReport: engineReport ?? { engine: model.engine, available: true },
            kind: "present",
            model,
          },
        ];
  const [selectedEngine, setSelectedEngine] = useState<LocalAiEngine>(() => {
    const initial =
      candidates.find((entry) => entry.model === model) ??
      candidates.find((entry) => entry.kind === "present") ??
      candidates[0];
    return initial?.engine ?? model.engine;
  });
  const candidate: EngineLoadCandidate = candidates.find(
    (entry) => entry.engine === selectedEngine,
  ) ??
    candidates[0] ?? {
      engine: model.engine,
      engineReport: engineReport ?? { engine: model.engine, available: true },
      kind: "present",
      model,
    };
  const siblings = (group ?? [model]).filter((entry) => entry !== candidate.model);
  const effectiveFacts = effectiveModelFacts(candidate.model ?? model, siblings);
  // An importable backend has no instance yet: model it from the entry's facts (with the
  // sibling fact fallback) until the import reports the real instance.
  const effectiveModel: LocalAiModelReport = candidate.model ?? {
    engine: candidate.engine,
    modelId: candidate.reference ?? model.modelId,
    name: model.name,
    capabilities: model.capabilities,
    capabilitiesKnown: model.capabilitiesKnown,
    state: "unloaded",
    format: model.format,
    architecture: model.architecture,
    quantVariant: model.quantVariant,
    sizeBytes: effectiveFacts.weightsBytes,
    trainedMaxContext: effectiveFacts.trainedMaxContext,
    kv: effectiveFacts.kv,
    kvCacheDtype: effectiveFacts.kvCacheDtype,
  };
  const savedProfile = profileFor(
    candidate.engine,
    candidate.model?.modelId ?? candidate.reference,
  );
  const candidateLoaded = candidate.model?.state === "loaded";
  const showSelector = candidates.length > 1;

  function selectCandidate(entry: EngineLoadCandidate) {
    if (entry.engine === candidate.engine) return;
    setSelectedEngine(entry.engine);
    setStep(0);
    draftKeyRef.current = "";
    setDraft(null);
  }

  function candidateDetail(entry: EngineLoadCandidate): string {
    if (entry.kind === "missing") return entry.reason ?? "Not installed";
    const entrySiblings = (group ?? [model]).filter((item) => item !== entry.model);
    const facts = effectiveModelFacts(entry.model ?? model, entrySiblings);
    const fit = candidateFitText(
      entry.model ?? model,
      entry.engineReport,
      profileFor(entry.engine, entry.model?.modelId ?? entry.reference),
      hardware,
      facts,
    );
    if (entry.kind === "import") {
      return fit ? `Imports local weights first · ${fit}` : "Imports local weights first";
    }
    const label = modelStatus(entry.model?.state ?? "unknown").label;
    return fit ? `${label} · ${fit}` : label;
  }

  const lines = draft?.profile ? summaryLines(draft.profile) : [];
  const blocked = draft?.error !== null && draft !== null;
  let stepLabel = "Review";
  if (step === 0 && mode === "load") stepLabel = "Configure";
  else if (step === 0 && mode === "unload") stepLabel = "Unload";
  else if (step === 0) stepLabel = "Default loads";
  let description: string;
  if (mode === "unload") {
    description = `Choose the backend running ${title} on ${workerName} to unload.`;
  } else if (showSelector && mode === "load") {
    description = `Choose the engine to load ${title} on ${workerName}, check its fit, then review.`;
  } else if (savedProfile) {
    description = "Reusing your saved settings from the last load — adjust anything, then review.";
  } else if (mode === "load") {
    description = `These settings apply when the model starts on ${workerName}. Check the fit, then review.`;
  } else {
    description = `Saved values apply on the next (re)start on ${workerName}; the running model keeps its current settings until then.`;
  }
  let confirmNote = "Confirming saves these settings for the next (re)start.";
  if (candidate.kind === "import") {
    confirmNote = `Confirming saves these settings, imports the existing weights on ${engineDisplayName(candidate.engine)}, then queues the load.`;
  } else if (mode === "load") {
    confirmNote = "Confirming saves these settings, then queues the load.";
  }
  let footerAction: ReactNode;
  if (mode === "unload") {
    footerAction = <span />;
  } else if (step === 1) {
    footerAction = (
      <Button disabled={blocked || disabled === true} onClick={() => submitRef.current?.()}>
        {mode === "load" ? "Save & load" : "Save default loads"}
      </Button>
    );
  } else if (candidateLoaded) {
    footerAction = <span />;
  } else {
    footerAction = (
      <Button disabled={blocked || disabled === true} onClick={() => setStep(1)}>
        Continue
      </Button>
    );
  }
  let dialogTitle: string;
  if (mode === "load") dialogTitle = `Load ${title}`;
  else if (mode === "unload") dialogTitle = `Unload ${title}`;
  else dialogTitle = `Default loads for ${title}`;
  const loadedModel = candidateLoaded ? candidate.model : undefined;
  const loadedFitText =
    loadedModel !== undefined
      ? candidateFitText(
          loadedModel,
          candidate.engineReport,
          savedProfile,
          hardware,
          effectiveFacts,
        )
      : undefined;
  const loadedPanel = loadedModel ? (
    <div className="flex flex-col gap-2">
      <p className="text-sm text-muted-foreground">
        Already loaded on {engineDisplayName(candidate.engine)}.
        {loadedFitText ? ` ${loadedFitText} reserved.` : ""}
      </p>
      <div>
        <Button
          variant="outline"
          disabled={disabled === true}
          onClick={() => {
            void (async () => {
              const queued = await onQueueLoad(loadedModel, candidate.engineReport);
              if (queued) onOpenChange(false);
            })();
          }}
        >
          Unload
        </Button>
      </div>
    </div>
  ) : null;
  const configureBody =
    mode === "unload" ? (
      <p className="text-sm text-muted-foreground">
        Not loaded on {engineDisplayName(candidate.engine)}.
      </p>
    ) : (
      <LocalAiModelConfig
        key={`${candidate.engine}:${effectiveModel.modelId}`}
        scope="model"
        engine={candidate.engine}
        modelId={effectiveModel.modelId}
        workerName={workerName}
        initialProfile={savedProfile}
        currentContextLength={
          effectiveModel.endpoint?.contextLength ??
          candidate.engineReport.endpoint?.contextLength ??
          effectiveModel.contextLength
        }
        trainedMaxContext={effectiveFacts.trainedMaxContext}
        weightsBytes={effectiveFacts.weightsBytes}
        measuredFootprintBytes={effectiveFacts.measuredFootprintBytes}
        kv={effectiveFacts.kv}
        kvCacheDtype={effectiveFacts.kvCacheDtype}
        declaration={effectiveModel.declaration}
        hardware={hardware}
        activeRequests={effectiveModel.activeRequests}
        waitingRequests={effectiveModel.waitingRequests}
        maxConcurrent={effectiveModel.maxConcurrent}
        disabled={disabled}
        hideSubmit
        submitRef={submitRef}
        onDraftChange={handleDraftChange}
        onSave={(profile) =>
          onSaveConfig(candidate.engine, candidate.model?.modelId ?? candidate.reference, profile)
        }
        onSaved={() => {
          void (async () => {
            if (mode === "load") {
              if (candidate.kind === "import" && candidate.reference && onQueuePull) {
                const pulled = await onQueuePull(
                  candidate.engineReport,
                  candidate.reference,
                  model,
                );
                if (!pulled) return;
              }
              const queued = await onQueueLoad(effectiveModel, candidate.engineReport);
              if (!queued) return;
            }
            onOpenChange(false);
          })();
        }}
      />
    );

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{dialogTitle}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap items-center gap-1.5">
          <Tag>{engineDisplayName(candidate.engine)}</Tag>
          {savedProfile ? <Tag>Saved settings</Tag> : null}
          {candidate.engineReport.version ? (
            <span className="font-mono text-[13px] text-muted-foreground">
              {candidate.engineReport.version}
            </span>
          ) : null}
          {effectiveModel.format ? (
            <span className="text-xs text-muted-foreground">{effectiveModel.format}</span>
          ) : null}
        </div>
        <p className="text-xs text-muted-foreground tabular-nums">
          Step {step + 1} of 2 · {stepLabel}
        </p>

        {showSelector ? (
          <div className="flex flex-col gap-1.5">
            <span className="text-sm font-medium">Engine</span>
            <div className="flex flex-col gap-1.5" role="radiogroup" aria-label="Engine">
              {candidates.map((entry) => {
                const selected = entry.engine === candidate.engine;
                const rowDisabled =
                  entry.kind === "missing" || instanceInFlight(entry.model) || disabled === true;
                return (
                  <button
                    key={entry.engine}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={rowDisabled}
                    onClick={() => selectCandidate(entry)}
                    className={cn(
                      "flex w-full flex-col gap-0.5 rounded-md border px-3 py-2 text-left",
                      selected && "border-primary/60 bg-accent",
                      rowDisabled && "opacity-60",
                    )}
                  >
                    <span className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
                      {engineDisplayName(entry.engine)}
                      {entry.model?.state === "loaded" ? <Tag>Loaded</Tag> : null}
                    </span>
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {candidateDetail(entry)}
                    </span>
                  </button>
                );
              })}
            </div>
            {candidate.kind === "import" ? (
              <span className="text-xs text-muted-foreground">
                These weights already exist on this machine — confirming imports them on{" "}
                {engineDisplayName(candidate.engine)} first, then loads.
              </span>
            ) : null}
          </div>
        ) : null}

        <div className={cn(step === 1 && "hidden")}>
          {loadedModel ? loadedPanel : configureBody}
        </div>

        {step === 1 ? (
          <div className="flex flex-col gap-3">
            {draft?.fit ? (
              <div className="flex flex-col gap-1.5">
                <p
                  className={cn(
                    "text-sm tabular-nums",
                    draft.fit.verdict === "shortfall" && "text-destructive",
                    draft.fit.verdict === "spill" && "text-signal-awaiting",
                    draft.fit.verdict === "unknown" && "text-muted-foreground",
                  )}
                >
                  {draft.fit.headline}
                </p>
                <LocalAiFitMeter fit={draft.fit} />
              </div>
            ) : null}
            {lines.length > 0 ? (
              <dl className="flex flex-col gap-1.5">
                {lines.map((line) => (
                  <div key={line.label} className="flex items-baseline justify-between gap-3">
                    <dt className="text-sm text-muted-foreground">{line.label}</dt>
                    <dd
                      className={cn(
                        "min-w-0 truncate text-right text-sm",
                        line.mono && "font-mono text-[13px]",
                      )}
                      title={line.value}
                    >
                      {line.value}
                    </dd>
                  </div>
                ))}
              </dl>
            ) : (
              <p className="text-sm text-muted-foreground">Engine defaults — nothing overridden.</p>
            )}
            {draft?.error ? (
              <p role="alert" className="text-sm text-destructive">
                {draft.error}
              </p>
            ) : null}
            <p className="text-xs text-muted-foreground">{confirmNote}</p>
          </div>
        ) : null}

        <div className="flex items-center justify-between gap-2">
          {step === 1 ? (
            <Button variant="outline" onClick={() => setStep(0)}>
              Back
            </Button>
          ) : (
            <span />
          )}
          {footerAction}
        </div>
      </DialogContent>
    </Dialog>
  );
}
