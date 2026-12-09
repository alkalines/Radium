import { useRef, useState } from "react";

import type { LocalAiEngineReport, LocalAiModelReport } from "contracts/local-ai/contract";
import type { LocalAiTuningProfile } from "contracts/local-ai/profiles";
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
import { engineDisplayName, type LocalAiHardwareFigures } from "./local-ai-preflight";
import { LocalAiModelConfig, type LocalAiConfigDraft } from "./local-ai-model-config";

/** One Review-step summary entry; `mono` renders Machine text (ids, images). */
interface SummaryLine {
  label: string;
  value: string;
  mono?: boolean;
}

/** The Review step's plain summary of a draft profile: only what the owner actually chose. */
function summaryLines(profile: LocalAiTuningProfile): SummaryLine[] {
  const lines: SummaryLine[] = [];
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
    if (profile.image) lines.push({ label: "Image", value: profile.image, mono: true });
  }
  if (profile.engine === "ollama" && profile.keepAlive) {
    lines.push({ label: "Keep alive", value: profile.keepAlive, mono: true });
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

/**
 * Load-time configuration for one model, as a two-step wizard in the shape LM Studio uses:
 * Configure (context, KV dtype, GPU distribution, fit — starting from the saved settings of
 * the last load, secondary knobs under Advanced Options) then Review (the draft choices and
 * the live fit named before anything queues). Confirming in load mode saves the profile first
 * and queues the load only after that save succeeds — commands to one engine serialize on the
 * Worker and load reads the stored profile, so the order holds — while configure mode saves
 * only, for the next (re)start. The form stays mounted across steps so Back preserves edits.
 */
export function LocalAiLoadDialog({
  mode,
  workerName,
  model,
  engineReport,
  hardware,
  savedProfile,
  disabled,
  onSaveConfig,
  onQueueLoad,
  onOpenChange,
}: {
  mode: "load" | "configure";
  workerName: string;
  model: LocalAiModelReport;
  engineReport?: LocalAiEngineReport;
  hardware?: LocalAiHardwareFigures;
  savedProfile?: LocalAiTuningProfile;
  disabled?: boolean;
  /** Save a profile for this model; resolves an inline error message or `null`. */
  onSaveConfig: (profile: LocalAiTuningProfile) => Promise<string | null>;
  /** Queue the load/start for this model after a successful save; resolves acceptance. */
  onQueueLoad: () => Promise<boolean>;
  onOpenChange: (open: boolean) => void;
}) {
  const title = model.name ?? model.modelId;
  const [step, setStep] = useState<0 | 1>(0);
  const submitRef = useRef<(() => void) | null>(null);
  const [draft, setDraft] = useState<LocalAiConfigDraft | null>(null);
  const draftKeyRef = useRef("");

  function handleDraftChange(next: LocalAiConfigDraft) {
    const key = JSON.stringify([next.profile, next.fitHeadline, next.error]);
    if (key === draftKeyRef.current) return;
    draftKeyRef.current = key;
    setDraft(next);
  }

  const lines = draft?.profile ? summaryLines(draft.profile) : [];
  const blocked = draft?.error !== null && draft !== null;
  let description: string;
  if (savedProfile) {
    description = "Reusing your saved settings from the last load — adjust anything, then review.";
  } else if (mode === "load") {
    description = `These settings apply when the model starts on ${workerName}. Check the fit, then review.`;
  } else {
    description = `Saved values apply on the next (re)start on ${workerName}; the running model keeps its current settings until then.`;
  }

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {mode === "load" ? "Load" : "Configure"} {title}
          </DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap items-center gap-1.5">
          <Tag>{engineDisplayName(model.engine)}</Tag>
          {savedProfile ? <Tag>Saved settings</Tag> : null}
          {engineReport?.version ? (
            <span className="font-mono text-[13px] text-muted-foreground">
              {engineReport.version}
            </span>
          ) : null}
          {model.format ? (
            <span className="text-xs text-muted-foreground">{model.format}</span>
          ) : null}
        </div>
        <p className="text-xs text-muted-foreground tabular-nums">
          Step {step + 1} of 2 · {step === 0 ? "Configure" : "Review"}
        </p>

        <div className={cn(step === 1 && "hidden")}>
          <LocalAiModelConfig
            scope="model"
            engine={model.engine}
            workerName={workerName}
            initialProfile={savedProfile}
            currentContextLength={model.contextLength}
            trainedMaxContext={model.trainedMaxContext}
            weightsBytes={model.sizeBytes}
            kv={model.kv}
            declaration={model.declaration}
            hardware={hardware}
            activeRequests={model.activeRequests}
            waitingRequests={model.waitingRequests}
            maxConcurrent={model.maxConcurrent}
            disabled={disabled}
            hideSubmit
            submitRef={submitRef}
            onDraftChange={handleDraftChange}
            successMessage={
              mode === "load" ? `Loading ${title}…` : `Saved configuration for ${title}.`
            }
            onSave={onSaveConfig}
            onSaved={() => {
              void (async () => {
                if (mode === "load") {
                  const queued = await onQueueLoad();
                  if (!queued) return;
                }
                onOpenChange(false);
              })();
            }}
          />
        </div>

        {step === 1 ? (
          <div className="flex flex-col gap-3">
            {draft?.fitHeadline ? (
              <p
                className={cn(
                  "text-sm tabular-nums",
                  draft.fitVerdict === "shortfall" && "text-destructive",
                  draft.fitVerdict === "spill" && "text-signal-awaiting",
                  draft.fitVerdict === "unknown" && "text-muted-foreground",
                )}
              >
                {draft.fitHeadline}
              </p>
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
            <p className="text-xs text-muted-foreground">
              {mode === "load"
                ? "Confirming saves these settings, then queues the load."
                : "Confirming saves these settings for the next (re)start."}
            </p>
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
          {step === 0 ? (
            <Button disabled={blocked || disabled === true} onClick={() => setStep(1)}>
              Continue
            </Button>
          ) : (
            <Button disabled={blocked || disabled === true} onClick={() => submitRef.current?.()}>
              {mode === "load" ? "Save & load" : "Save configuration"}
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
