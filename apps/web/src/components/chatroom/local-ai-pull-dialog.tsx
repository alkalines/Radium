import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { TriangleAlertIcon } from "lucide-react";
import { toast } from "sonner";

import type { LocalAiCommandPayload, LocalAiPreflight } from "contracts/local-ai/contract";
import type { LocalAiEngine } from "contracts/local-ai/profiles";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Tag } from "@/components/harness/group-list";
import { cn } from "@/lib/utils";
import { useTRPC } from "@/lib/use-trpc";
import {
  capabilityLabel,
  describeLocalAiError,
  engineDisplayName,
  evidenceLabel,
  formatBytes,
  formatContextLength,
  latestPreflight,
  latestResolution,
  localAiEngineIds,
  preflightNeedsPullAnyway,
  sufficiencyLabel,
} from "./local-ai-preflight";

/** Queues one signed command on a Worker; resolves `true` when the server accepted it. */
export type QueueLocalAiCommand = (
  workerId: string,
  command: LocalAiCommandPayload,
  options?: { engine?: LocalAiEngine; clientId?: string },
) => Promise<boolean>;

const wizardStepLabels = ["Model", "Configure", "Workers", "Review"] as const;

/** How the owner sources the model in the pull wizard's first step. */
type PullSourceChoice = "preset" | "custom";

/** One online Worker the pull can target. */
export type LocalAiPullWorker = { workerId: string; name: string };

/**
 * Pull wizard: first ask preset or custom model (the chosen path expands inline), configure
 * variant/context/backend (or review the preset's facts), then select one or more Workers near
 * the end, and confirm at Review where each selected Worker's preflight verdict is shown for
 * custom pulls. Resolution previews against the first selected Worker; confirming queues one
 * pull (or preset image pull) per selected Worker. Results arrive through bounded reports,
 * matched back by generated `clientId`s; while a Worker is silent the wizard waits honestly.
 */
export function LocalAiPullDialog({
  workspaceId,
  onlineWorkers,
  queueCommand,
  onOpenChange,
}: {
  workspaceId?: string;
  onlineWorkers: readonly LocalAiPullWorker[];
  queueCommand: QueueLocalAiCommand;
  onOpenChange: (open: boolean) => void;
}) {
  const trpc = useTRPC();
  const [sourceChoice, setSourceChoice] = useState<PullSourceChoice | null>(null);
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(null);
  const [rawSelectedWorkerIds, setRawSelectedWorkerIds] = useState<string[]>(() =>
    onlineWorkers[0] ? [onlineWorkers[0].workerId] : [],
  );
  // Effective selection derived during render: kept selections still online, seeded with the
  // first online Worker — no synchronizing effect needed.
  const keptSelection = rawSelectedWorkerIds.filter((id) =>
    onlineWorkers.some((worker) => worker.workerId === id),
  );
  let selectedWorkerIds = keptSelection;
  if (selectedWorkerIds.length === 0 && onlineWorkers[0]) {
    selectedWorkerIds = [onlineWorkers[0].workerId];
  }
  // The preview Worker resolution/preflight run against: first selected, else first online.
  const workerId = selectedWorkerIds[0] ?? onlineWorkers[0]?.workerId ?? "";
  const [reference, setReference] = useState("");
  const [engineId, setEngineId] = useState<LocalAiEngine | null>(null);
  const [resolveClientId, setResolveClientId] = useState<string | null>(null);
  const [resolvedReference, setResolvedReference] = useState("");
  const [selectedVariantId, setSelectedVariantId] = useState<string | null>(null);
  const [contextInput, setContextInput] = useState("");
  const [experimental, setExperimental] = useState(false);
  const [preflightClientIds, setPreflightClientIds] = useState<Record<string, string>>({});
  const [pullAnyway, setPullAnyway] = useState(false);
  const [step, setStep] = useState<0 | 1 | 2 | 3>(0);
  const autoPreflightKeysRef = useRef(new Map<string, string>());
  const [storeRootOverride, setStoreRootOverride] = useState("");
  const [pendingAction, setPendingAction] = useState<string | null>(null);

  // The dialog polls reported state while open: resolutions and verdicts land in reports.
  const stateQuery = useQuery(
    trpc.workers.localAi.state.queryOptions(
      { workspace: workspaceId ?? "" },
      { enabled: Boolean(workspaceId), refetchInterval: 3000 },
    ),
  );
  const report = stateQuery.data?.find((row) => row.workerId === workerId)?.report ?? null;
  // Presets are the same built-in registry on every Worker; offer them before any selection.
  const presets =
    stateQuery.data?.find((row) => (row.report?.presets?.length ?? 0) > 0)?.report?.presets ?? [];
  const selectedPreset = presets.find((preset) => preset.id === selectedPresetId);

  const defaultEngine = report?.engines.find(
    (engine) => engine.available && engine.engine === "docker-model-runner",
  )
    ? "docker-model-runner"
    : (report?.engines.find((engine) => engine.available)?.engine ?? null);
  const effectiveEngine = engineId ?? defaultEngine;
  const engineReport = report?.engines.find((engine) => engine.engine === effectiveEngine);

  const trimmedReference = reference.trim();
  const resolution = latestResolution(
    report?.resolutions ?? [],
    resolveClientId,
    resolveClientId ? resolvedReference : trimmedReference,
  );
  const variants = resolution?.variants ?? [];
  const effectiveVariantId = selectedVariantId ?? variants[0]?.id ?? null;

  const contextNumber = contextInput.trim() === "" ? null : Number(contextInput);
  const contextInvalid =
    contextNumber !== null &&
    (!Number.isInteger(contextNumber) || contextNumber < 1 || contextNumber > 10_000_000);
  const validContext = contextNumber !== null && !contextInvalid ? contextNumber : undefined;
  const trainedMax = resolution?.trainedMaxContext;
  const beyondTrained =
    validContext !== undefined && trainedMax !== undefined && validContext > trainedMax;

  const verdicts = selectedWorkerIds.map((id) => ({
    workerId: id,
    workerName: onlineWorkers.find((worker) => worker.workerId === id)?.name ?? id.slice(0, 8),
    preflight:
      sourceChoice === "custom"
        ? latestPreflight(
            stateQuery.data?.find((row) => row.workerId === id)?.report?.preflights ?? [],
            {
              clientId: preflightClientIds[id] ?? null,
              reference: resolvedReference || trimmedReference,
              variantId: effectiveVariantId ?? undefined,
              contextLength: validContext,
            },
          )
        : null,
  }));
  const awaitingVerdicts =
    sourceChoice === "custom" && verdicts.some((verdict) => verdict.preflight === null);
  const needsConfirmation = verdicts.some(
    (verdict) => verdict.preflight !== null && preflightNeedsPullAnyway(verdict.preflight),
  );
  const storeRoot = storeRootOverride.trim() || undefined;

  function resetPreflight() {
    setPreflightClientIds({});
    autoPreflightKeysRef.current.clear();
    setPullAnyway(false);
  }

  /** Toggle one online Worker in the multi-selection; a new preview (first) Worker re-resolves. */
  function toggleWorker(id: string, checked: boolean) {
    const next = checked
      ? [...selectedWorkerIds, id]
      : selectedWorkerIds.filter((entry) => entry !== id);
    if (next[0] !== selectedWorkerIds[0]) {
      setEngineId(null);
      setResolveClientId(null);
      setResolvedReference("");
      setSelectedVariantId(null);
      resetPreflight();
    }
    setRawSelectedWorkerIds(next);
  }

  async function resolveReference() {
    if (!workerId || !trimmedReference || pendingAction || !workspaceId) return;
    const clientId = crypto.randomUUID();
    setPendingAction("resolve");
    const queued = await queueCommand(
      workerId,
      { kind: "resolve", reference: trimmedReference },
      { clientId },
    );
    if (queued) {
      setResolveClientId(clientId);
      setResolvedReference(trimmedReference);
      setSelectedVariantId(null);
      resetPreflight();
      toast.success("Resolving…");
    }
    setPendingAction(null);
  }

  async function checkFitFor(targetWorkerId: string) {
    if (!targetWorkerId || !trimmedReference || contextInvalid) return;
    if (beyondTrained && !experimental) return;
    const clientId = crypto.randomUUID();
    setPendingAction("preflight");
    const queued = await queueCommand(
      targetWorkerId,
      {
        kind: "preflight",
        reference: trimmedReference,
        ...(effectiveVariantId ? { variant: effectiveVariantId } : {}),
        ...(validContext !== undefined ? { contextLength: validContext } : {}),
        ...(beyondTrained ? { experimentalContext: true as const } : {}),
        ...(storeRoot ? { storeRoot } : {}),
      },
      { clientId },
    );
    if (queued) {
      setPreflightClientIds((previous) => ({ ...previous, [targetWorkerId]: clientId }));
    }
    setPendingAction(null);
  }

  const canContinueFromModel =
    sourceChoice === "preset"
      ? selectedPreset !== undefined
      : Boolean(workerId && trimmedReference && !resolution?.errorCode);
  let continueFromModelTitle: string | undefined;
  if (sourceChoice === "preset" && !selectedPreset) {
    continueFromModelTitle = "Choose a preset, or pull a custom model instead.";
  } else if (sourceChoice === "custom" && resolution?.errorCode) {
    continueFromModelTitle = "Fix the resolution error above first.";
  } else if (sourceChoice === "custom" && !trimmedReference) {
    continueFromModelTitle = "Enter a model reference.";
  } else if (sourceChoice === null) {
    continueFromModelTitle = "Choose a preset, or pull a custom model.";
  }
  let configureBlockedReason: string | null = null;
  if (sourceChoice === "custom") {
    if (contextInvalid) {
      configureBlockedReason = "Enter a context length between 1 and 10,000,000 tokens.";
    } else if (beyondTrained && !experimental) {
      configureBlockedReason = "Beyond the trained maximum needs the experimental acknowledgement.";
    } else if (variants.length > 0 && !effectiveVariantId) {
      configureBlockedReason = "Choose a variant first.";
    }
  }
  const canContinueFromConfigure = configureBlockedReason === null;
  const canContinueFromWorkers = selectedWorkerIds.length > 0;

  function stepBack() {
    if (step === 3) setStep(2);
    else if (step === 2) setStep(1);
    else setStep(0);
  }

  const pullBlockedReason = pullBlockedReasonFor({
    workerCount: selectedWorkerIds.length,
    reference: sourceChoice === "preset" ? (selectedPreset?.id ?? "") : trimmedReference,
    engine: sourceChoice === "preset" ? "custom-image" : effectiveEngine,
    needsVariant: sourceChoice === "custom" && variants.length > 0 && !effectiveVariantId,
    contextInvalid: sourceChoice === "custom" && contextInvalid,
    beyondTrained: sourceChoice === "custom" && beyondTrained,
    experimental,
    resolutionErrorCode: sourceChoice === "custom" ? resolution?.errorCode : undefined,
    hasPreflight: sourceChoice === "preset" ? true : !awaitingVerdicts && verdicts.length > 0,
    needsConfirmation: needsConfirmation && !pullAnyway,
  });

  // Zero-step flow: resolving and preflighting happen automatically (debounced) as the
  // reference/variant/context choices settle, instead of manual Resolve / Check fit buttons.
  // Each distinct choice tuple queues exactly once; report polls re-rendering the dialog do
  // not re-queue it.
  const autoResolveKeyRef = useRef<string | null>(null);
  const resolveReferenceRef = useRef(resolveReference);
  useEffect(() => {
    resolveReferenceRef.current = resolveReference;
  });
  useEffect(() => {
    if (!workerId || !trimmedReference) return;
    const key = `${workerId}\n${trimmedReference}`;
    if (autoResolveKeyRef.current === key) return;
    const timer = setTimeout(() => {
      autoResolveKeyRef.current = key;
      void resolveReferenceRef.current();
    }, 700);
    return () => clearTimeout(timer);
  }, [workerId, trimmedReference]);

  const checkFitForRef = useRef(checkFitFor);
  useEffect(() => {
    checkFitForRef.current = checkFitFor;
  });
  useEffect(() => {
    if (
      step < 1 ||
      sourceChoice !== "custom" ||
      !resolution ||
      contextInvalid ||
      (beyondTrained && !experimental)
    ) {
      return;
    }
    const targets = selectedWorkerIds;
    if (targets.length === 0) return;
    const timer = setTimeout(() => {
      void (async () => {
        for (const target of targets) {
          const key = [
            target,
            trimmedReference,
            effectiveVariantId ?? "",
            validContext ?? "",
            storeRoot ?? "",
          ].join("\n");
          if (autoPreflightKeysRef.current.get(target) === key) continue;
          autoPreflightKeysRef.current.set(target, key);
          await checkFitForRef.current(target);
        }
      })();
    }, 700);
    return () => clearTimeout(timer);
  }, [
    step,
    sourceChoice,
    resolution,
    selectedWorkerIds,
    workerId,
    trimmedReference,
    effectiveVariantId,
    validContext,
    storeRoot,
    contextInvalid,
    beyondTrained,
    experimental,
  ]);

  /**
   * Confirm at Review: queue one pull (custom reference/variant/context) — or one preset image
   * install — per selected Worker. Partial failures are reported per count, never hidden.
   */
  async function pull() {
    if (pullBlockedReason || pendingAction || selectedWorkerIds.length === 0) return;
    setPendingAction("pull");
    let failures = 0;
    for (const target of selectedWorkerIds) {
      let queued: boolean;
      if (sourceChoice === "preset") {
        if (!selectedPreset) {
          failures += 1;
          continue;
        }
        queued = await queueCommand(
          target,
          { kind: "install", engine: "custom-image", modelId: selectedPreset.id },
          { engine: "custom-image" },
        );
      } else {
        if (!effectiveEngine) {
          failures += 1;
          continue;
        }
        queued = await queueCommand(
          target,
          {
            kind: "pull",
            engine: effectiveEngine,
            reference: trimmedReference,
            ...(effectiveVariantId ? { variant: effectiveVariantId } : {}),
            ...(validContext !== undefined ? { contextLength: validContext } : {}),
            ...(beyondTrained ? { experimentalContext: true as const } : {}),
            ...(storeRoot ? { storeRoot } : {}),
          },
          { engine: effectiveEngine },
        );
      }
      if (!queued) failures += 1;
    }
    setPendingAction(null);
    if (failures === 0) {
      let message = "Pull queued";
      if (sourceChoice === "preset") {
        message = `Pulling ${selectedPreset?.image} on ${selectedWorkerIds.length} Worker(s) — it appears in your models once pulled.`;
      } else if (selectedWorkerIds.length > 1) {
        message = `Pull queued on ${selectedWorkerIds.length} Workers`;
      }
      toast.success(message);
      onOpenChange(false);
    } else {
      toast.error(
        `${failures} of ${selectedWorkerIds.length} pulls could not be queued (see above).`,
      );
    }
  }

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Pull model</DialogTitle>
          <DialogDescription>
            Pick a preset or paste a reference, configure it, choose Workers, then review the fit
            before anything downloads.
          </DialogDescription>
        </DialogHeader>
        <p className="text-xs text-muted-foreground tabular-nums">
          Step {step + 1} of 4 · {wizardStepLabels[step]}
        </p>

        {step === 0 ? (
          <FieldGroup>
            <button
              type="button"
              aria-expanded={sourceChoice === "preset"}
              onClick={() => setSourceChoice("preset")}
              className={cn(
                "flex w-full flex-col gap-1 rounded-md border px-3 py-2.5 text-left",
                sourceChoice === "preset" && "border-primary/60 bg-accent",
              )}
            >
              <span className="text-sm font-medium">Use a preset</span>
              <span className="text-xs text-muted-foreground">
                A known serving recipe with its dedicated image — pulled only if you choose it.
              </span>
            </button>
            {sourceChoice === "preset" && presets.length === 0 ? (
              <FieldDescription>No presets reported by an online Worker yet.</FieldDescription>
            ) : null}
            {sourceChoice === "preset" && presets.length > 0 ? (
              <RadioGroup
                value={selectedPresetId ?? ""}
                onValueChange={(value) => setSelectedPresetId(value)}
              >
                {presets.map((preset) => (
                  <div key={preset.id} className="flex items-start gap-3 rounded-md px-1 py-1.5">
                    <RadioGroupItem
                      id={`local-ai-preset-${preset.id}`}
                      value={preset.id}
                      className="mt-1"
                    />
                    <label
                      htmlFor={`local-ai-preset-${preset.id}`}
                      className="flex min-w-0 flex-1 flex-col gap-1"
                    >
                      <span className="flex flex-wrap items-center gap-1.5">
                        <span className="font-medium">{preset.label ?? preset.id}</span>
                        {preset.capabilities.map((capability) => (
                          <Tag key={capability}>{capabilityLabel(capability)}</Tag>
                        ))}
                      </span>
                      {preset.description ? (
                        <span className="text-xs text-muted-foreground">{preset.description}</span>
                      ) : null}
                      <span
                        className="truncate font-mono text-[13px] text-muted-foreground"
                        title={preset.image}
                      >
                        {preset.image}
                      </span>
                    </label>
                  </div>
                ))}
              </RadioGroup>
            ) : null}

            <button
              type="button"
              aria-expanded={sourceChoice === "custom"}
              onClick={() => setSourceChoice("custom")}
              className={cn(
                "flex w-full flex-col gap-1 rounded-md border px-3 py-2.5 text-left",
                sourceChoice === "custom" && "border-primary/60 bg-accent",
              )}
            >
              <span className="text-sm font-medium">Pull a custom model</span>
              <span className="text-xs text-muted-foreground">
                Paste a Hugging Face or engine reference; it resolves on a Worker before anything
                downloads.
              </span>
            </button>
            {sourceChoice === "custom" ? (
              <>
                <Field>
                  <FieldLabel htmlFor="local-ai-reference">Model reference</FieldLabel>
                  <Input
                    id="local-ai-reference"
                    className="font-mono"
                    placeholder="hf.co/owner/repo, engine tag, or URL"
                    value={reference}
                    disabled={pendingAction !== null}
                    onChange={(event) => {
                      setReference(event.target.value);
                      resetPreflight();
                    }}
                  />
                </Field>
                {resolveClientId && !resolution ? (
                  <span className="flex items-center gap-2 text-sm text-muted-foreground">
                    <Spinner /> Resolving on the preview Worker…
                  </span>
                ) : null}
                {resolution?.errorCode ? (
                  <Alert variant="destructive">
                    <TriangleAlertIcon />
                    <AlertTitle>{describeLocalAiError(resolution.errorCode).title}</AlertTitle>
                    <AlertDescription className="flex flex-col gap-1">
                      <span>{describeLocalAiError(resolution.errorCode).detail}</span>
                      <span className="font-mono text-[11px] text-subtle-foreground">
                        {resolution.errorCode}
                      </span>
                    </AlertDescription>
                  </Alert>
                ) : null}
                {resolution && resolution.gated !== "public" && resolution.gated !== "unknown" ? (
                  <Alert>
                    <TriangleAlertIcon />
                    <AlertTitle>
                      {resolution.gated === "private" ? "Private repository" : "Gated repository"}
                    </AlertTitle>
                    <AlertDescription>
                      Needs {resolution.authRequired ?? "a Hugging Face token"} on the Worker
                      machine.
                    </AlertDescription>
                  </Alert>
                ) : null}
              </>
            ) : null}
          </FieldGroup>
        ) : null}

        {step === 1 && sourceChoice === "preset" ? (
          <div className="flex flex-col gap-2 text-sm">
            <span className="flex flex-wrap items-center gap-1.5">
              <span className="font-medium">{selectedPreset?.label ?? selectedPresetId}</span>
              {selectedPreset?.capabilities.map((capability) => (
                <Tag key={capability}>{capabilityLabel(capability)}</Tag>
              ))}
            </span>
            {selectedPreset?.description ? (
              <span className="text-muted-foreground">{selectedPreset.description}</span>
            ) : null}
            <span className="font-mono text-[13px] text-muted-foreground">
              {selectedPreset?.image}
            </span>
            <span className="text-muted-foreground">
              No variant or context to choose — the preset recipe carries its launch settings. Its
              image pulls to every Worker you select next.
            </span>
          </div>
        ) : null}

        {step === 1 && sourceChoice === "custom" ? (
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="local-ai-engine">Backend</FieldLabel>
              <Select
                value={effectiveEngine ?? ""}
                onValueChange={(value) => {
                  setEngineId(value as LocalAiEngine);
                  resetPreflight();
                }}
              >
                <SelectTrigger id="local-ai-engine">
                  <SelectValue placeholder="Choose a backend" />
                </SelectTrigger>
                <SelectContent>
                  {localAiEngineIds.map((engine) => {
                    const found = report?.engines.find((entry) => entry.engine === engine);
                    return (
                      <SelectItem key={engine} value={engine}>
                        {engineDisplayName(engine)}
                        {found && !found.available ? " — unavailable" : ""}
                      </SelectItem>
                    );
                  })}
                </SelectContent>
              </Select>
              {report === null ? (
                <FieldDescription>No engine report from this Worker yet.</FieldDescription>
              ) : null}
            </Field>

            {resolution && variants.length > 0 ? (
              <Field>
                <FieldLabel>Variant</FieldLabel>
                <RadioGroup
                  value={effectiveVariantId ?? ""}
                  onValueChange={(value) => {
                    setSelectedVariantId(value);
                    resetPreflight();
                  }}
                >
                  {variants.map((variant) => (
                    <div key={variant.id} className="flex items-start gap-3 rounded-md px-1 py-1.5">
                      <RadioGroupItem
                        id={`local-ai-variant-${variant.id}`}
                        value={variant.id}
                        className="mt-1"
                      />
                      <label
                        htmlFor={`local-ai-variant-${variant.id}`}
                        className="flex min-w-0 flex-1 flex-col"
                      >
                        <span className="truncate font-medium">{variant.label ?? variant.id}</span>
                        <span
                          className="truncate font-mono text-[13px] text-muted-foreground"
                          title={variant.id}
                        >
                          {variant.id}
                        </span>
                        <span className="text-xs text-muted-foreground tabular-nums">
                          {[variant.format, formatBytes(variant.sizeBytes)]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                      </label>
                    </div>
                  ))}
                </RadioGroup>
              </Field>
            ) : null}

            <Field>
              <FieldLabel htmlFor="local-ai-context">Context length (tokens)</FieldLabel>
              <Input
                id="local-ai-context"
                type="number"
                min={1}
                max={10_000_000}
                inputMode="numeric"
                className="tabular-nums"
                placeholder={
                  trainedMax
                    ? `Trained max ${trainedMax.toLocaleString("en-US")}`
                    : "Engine default"
                }
                value={contextInput}
                disabled={pendingAction !== null}
                onChange={(event) => {
                  setContextInput(event.target.value);
                  resetPreflight();
                }}
              />
              {trainedMax ? (
                <FieldDescription>
                  Trained maximum is {formatContextLength(trainedMax)}. Larger choices are
                  experimental rope scaling.
                </FieldDescription>
              ) : null}
            </Field>
            {beyondTrained ? (
              <Field orientation="horizontal">
                <Checkbox
                  id="local-ai-experimental"
                  checked={experimental}
                  onCheckedChange={(value) => setExperimental(value === true)}
                />
                <FieldLabel htmlFor="local-ai-experimental" className="font-normal">
                  Use beyond-trained context (experimental rope scaling)
                </FieldLabel>
              </Field>
            ) : null}
            <Field>
              <FieldLabel htmlFor="local-ai-store-root">Store root (optional)</FieldLabel>
              <Input
                id="local-ai-store-root"
                className="font-mono"
                placeholder="Engine default"
                value={storeRootOverride}
                disabled={pendingAction !== null}
                onChange={(event) => {
                  setStoreRootOverride(event.target.value);
                  resetPreflight();
                }}
              />
              <FieldDescription className="break-all">
                {engineReport?.storeRoot ? (
                  <>
                    This backend stores models under{" "}
                    <span className="font-mono text-[13px]">{engineReport.storeRoot}</span>. An
                    override applies to this pull.
                  </>
                ) : (
                  "Leave empty for the backend default root."
                )}
              </FieldDescription>
            </Field>
          </FieldGroup>
        ) : null}

        {step === 2 ? (
          <FieldGroup>
            <Field>
              <FieldLabel>Workers</FieldLabel>
              <FieldDescription>
                The pull queues to every selected Worker. Resolution previews against the first
                selected Worker
                {selectedWorkerIds[0]
                  ? ` (${onlineWorkers.find((worker) => worker.workerId === selectedWorkerIds[0])?.name ?? ""})`
                  : ""}
                .
              </FieldDescription>
            </Field>
            {onlineWorkers.map((worker) => (
              <Field key={worker.workerId} orientation="horizontal">
                <Checkbox
                  id={`local-ai-pull-worker-${worker.workerId}`}
                  checked={selectedWorkerIds.includes(worker.workerId)}
                  disabled={pendingAction !== null}
                  onCheckedChange={(value) => toggleWorker(worker.workerId, value === true)}
                />
                <FieldLabel
                  htmlFor={`local-ai-pull-worker-${worker.workerId}`}
                  className="font-normal"
                >
                  {worker.name}
                </FieldLabel>
                {selectedWorkerIds[0] === worker.workerId ? <Tag>Preview</Tag> : null}
              </Field>
            ))}
            {onlineWorkers.length === 0 ? (
              <FieldDescription>No online Worker to pull onto.</FieldDescription>
            ) : null}
          </FieldGroup>
        ) : null}

        {step === 3 && sourceChoice === "preset" ? (
          <div className="flex flex-col gap-1.5 text-sm">
            <span>
              <span className="text-muted-foreground">Preset · </span>
              {selectedPreset?.label ?? selectedPresetId}
            </span>
            <span className="min-w-0">
              <span className="text-muted-foreground">Image · </span>
              <span className="font-mono text-[13px]" title={selectedPreset?.image}>
                {selectedPreset?.image}
              </span>
            </span>
            <span className="tabular-nums">
              <span className="text-muted-foreground">Workers · </span>
              {selectedWorkerIds.length} {selectedWorkerIds.length === 1 ? "Worker" : "Workers"}
            </span>
          </div>
        ) : null}

        {step === 3 && sourceChoice === "custom" ? (
          <div className="flex flex-col gap-1.5 text-sm">
            <span className="min-w-0">
              <span className="text-muted-foreground">Reference · </span>
              <span className="font-mono text-[13px]" title={trimmedReference}>
                {trimmedReference}
              </span>
            </span>
            <span>
              <span className="text-muted-foreground">Backend · </span>
              {effectiveEngine ? engineDisplayName(effectiveEngine) : "—"}
            </span>
            {effectiveVariantId ? (
              <span className="min-w-0">
                <span className="text-muted-foreground">Variant · </span>
                <span className="font-mono text-[13px]" title={effectiveVariantId}>
                  {effectiveVariantId}
                </span>
              </span>
            ) : null}
            {validContext !== undefined ? (
              <span className="tabular-nums">
                <span className="text-muted-foreground">Context · </span>
                {validContext.toLocaleString("en-US")} tokens
              </span>
            ) : null}
            <span className="tabular-nums">
              <span className="text-muted-foreground">Workers · </span>
              {selectedWorkerIds.length} {selectedWorkerIds.length === 1 ? "Worker" : "Workers"}
            </span>
          </div>
        ) : null}

        {step === 3 && sourceChoice === "custom"
          ? verdicts.map((verdict) => (
              <div key={verdict.workerId} className="flex flex-col gap-1.5">
                <span className="text-sm font-medium">{verdict.workerName}</span>
                {verdict.preflight ? (
                  <PreflightVerdict preflight={verdict.preflight} />
                ) : (
                  <span className="flex items-center gap-2 text-sm text-muted-foreground">
                    <Spinner /> Checking fit on {verdict.workerName}…
                  </span>
                )}
              </div>
            ))
          : null}

        {step === 3 && needsConfirmation ? (
          <Field orientation="horizontal">
            <Checkbox
              id="local-ai-pull-anyway"
              checked={pullAnyway}
              onCheckedChange={(value) => setPullAnyway(value === true)}
            />
            <FieldLabel htmlFor="local-ai-pull-anyway" className="font-normal">
              Pull anyway
            </FieldLabel>
          </Field>
        ) : null}

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={pendingAction !== null}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          {step > 0 ? (
            <Button
              type="button"
              variant="outline"
              disabled={pendingAction !== null}
              onClick={stepBack}
            >
              Back
            </Button>
          ) : null}
          {step === 0 ? (
            <Button
              type="button"
              disabled={!canContinueFromModel || pendingAction !== null}
              title={continueFromModelTitle}
              onClick={() => setStep(1)}
            >
              Continue
            </Button>
          ) : null}
          {step === 1 ? (
            <Button
              type="button"
              disabled={!canContinueFromConfigure || pendingAction !== null}
              title={configureBlockedReason ?? undefined}
              onClick={() => setStep(2)}
            >
              Continue
            </Button>
          ) : null}
          {step === 2 ? (
            <Button
              type="button"
              disabled={!canContinueFromWorkers || pendingAction !== null}
              title={canContinueFromWorkers ? undefined : "Choose at least one Worker first."}
              onClick={() => setStep(3)}
            >
              Continue
            </Button>
          ) : null}
          {step === 3 ? (
            <Button
              type="button"
              disabled={pullBlockedReason !== null || pendingAction !== null}
              title={pullBlockedReason ?? undefined}
              onClick={() => void pull()}
            >
              {pendingAction === "pull" ? <Spinner data-icon="inline-start" /> : null}
              {sourceChoice === "preset" ? "Pull preset" : "Pull model"}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** First reason the Pull button is disabled, or `null` when the pull may queue. */
function pullBlockedReasonFor(input: {
  workerCount: number;
  reference: string;
  engine: LocalAiEngine | null;
  needsVariant: boolean;
  contextInvalid: boolean;
  beyondTrained: boolean;
  experimental: boolean;
  resolutionErrorCode: string | undefined;
  hasPreflight: boolean;
  needsConfirmation: boolean;
}): string | null {
  if (input.workerCount === 0) return "Choose at least one Worker first.";
  if (!input.reference) return "Enter a model reference first.";
  if (!input.engine) return "Choose an engine first.";
  if (input.needsVariant) return "Choose a variant first.";
  if (input.contextInvalid) {
    return "Enter a context length between 1 and 10,000,000 tokens.";
  }
  if (input.beyondTrained && !input.experimental) {
    return "Beyond the trained maximum needs the experimental acknowledgement.";
  }
  if (input.resolutionErrorCode) {
    return `Resolution failed: ${describeLocalAiError(input.resolutionErrorCode).title}.`;
  }
  if (!input.hasPreflight) return "Waiting for the fit verdict…";
  if (input.needsConfirmation) return "Confirm “Pull anyway” against this verdict first.";
  return null;
}

/** Footprint line: a known band, a weights-only lower bound, or an honest unknown. */
function footprintText(preflight: LocalAiPreflight): string {
  if (preflight.footprintMinBytes === undefined || preflight.footprintMinBytes === null) {
    return "Footprint unknown";
  }
  if (preflight.footprintKnown && preflight.footprintMaxBytes != null) {
    return `${formatBytes(preflight.footprintMinBytes)}–${formatBytes(preflight.footprintMaxBytes)} estimated footprint`;
  }
  return `at least ${formatBytes(preflight.footprintMinBytes)} (unknown range)`;
}

/** The Worker's advisory fit verdict for the current variant/context choice. */
function PreflightVerdict({ preflight }: { preflight: LocalAiPreflight }) {
  const insufficient =
    preflight.sufficiency === "insufficient_memory" ||
    preflight.sufficiency === "insufficient_disk" ||
    preflight.sufficiency === "engine_missing" ||
    preflight.sufficiency === "unsupported_format";
  const footprint = footprintText(preflight);
  const serving =
    preflight.servingEngines.length === 0
      ? "No serving engine named"
      : preflight.servingEngines
          .map(
            (entry) =>
              `${engineDisplayName(entry.engine)}${entry.available ? "" : " (needs install)"}`,
          )
          .join(", ");

  return (
    <Alert variant={insufficient ? "destructive" : "default"}>
      <AlertTitle>{sufficiencyLabel(preflight.sufficiency)}</AlertTitle>
      <AlertDescription className="flex flex-col gap-1">
        <span>Serving engine: {serving}</span>
        {preflight.import ? (
          <span>
            Already on this machine in {engineDisplayName(preflight.import.sourceEngine)} — import
            adds ~{formatBytes(preflight.import.addedBytes)}
            {preflight.import.crossFilesystem ? " (cross-filesystem copy)" : ""}.
          </span>
        ) : (
          <span>
            {preflight.storageBytes === undefined
              ? "Storage cost unknown"
              : `~${formatBytes(preflight.storageBytes)} to download`}
          </span>
        )}
        <span className="tabular-nums">{footprint}</span>
        {preflight.spillBytes ? (
          <span className="tabular-nums">
            ~{formatBytes(preflight.spillBytes)} would spill from VRAM to system RAM.
          </span>
        ) : null}
        {!preflight.hardwareKnown ? <span>Machine memory unknown.</span> : null}
        {preflight.evidence
          .flatMap((line) => {
            const label = evidenceLabel(line);
            return label === null ? [] : [label];
          })
          .map((line) => (
            <span key={line} className="text-xs text-muted-foreground">
              {line}
            </span>
          ))}
        {preflight.errorCode ? (
          <span className="flex flex-col gap-0.5">
            <span>{describeLocalAiError(preflight.errorCode).title}</span>
            <span className="text-xs">{describeLocalAiError(preflight.errorCode).detail}</span>
            <span className="font-mono text-[11px] text-subtle-foreground">
              {preflight.errorCode}
            </span>
          </span>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}
