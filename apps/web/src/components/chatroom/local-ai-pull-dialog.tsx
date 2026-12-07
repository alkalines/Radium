import { useState } from "react";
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
import { useTRPC } from "@/lib/use-trpc";
import {
  engineDisplayName,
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

/** One online Worker the pull can target. */
export type LocalAiPullWorker = { workerId: string; name: string };

/**
 * Pull flow for one Worker: resolve a model reference on the Worker, pick a quantization
 * variant and context length, read the Worker's preflight verdict for exactly those choices,
 * then queue the pull. Resolution and preflight results arrive through the Worker's bounded
 * reports, matched back by the `clientId` this dialog generated for each command; while the
 * Worker is silent the dialog waits honestly instead of showing fabricated data.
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
  const [workerId, setWorkerId] = useState(() => onlineWorkers[0]?.workerId ?? "");
  const [reference, setReference] = useState("");
  const [engineId, setEngineId] = useState<LocalAiEngine | null>(null);
  const [resolveClientId, setResolveClientId] = useState<string | null>(null);
  const [resolvedReference, setResolvedReference] = useState("");
  const [selectedVariantId, setSelectedVariantId] = useState<string | null>(null);
  const [contextInput, setContextInput] = useState("");
  const [experimental, setExperimental] = useState(false);
  const [preflightClientId, setPreflightClientId] = useState<string | null>(null);
  const [pullAnyway, setPullAnyway] = useState(false);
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

  const preflight = latestPreflight(report?.preflights ?? [], {
    clientId: preflightClientId,
    reference: resolvedReference || trimmedReference,
    variantId: effectiveVariantId ?? undefined,
    contextLength: validContext,
  });
  const needsConfirmation = preflight !== null && preflightNeedsPullAnyway(preflight);
  const storeRoot = storeRootOverride.trim() || undefined;

  function resetPreflight() {
    setPreflightClientId(null);
    setPullAnyway(false);
  }

  function changeWorker(next: string) {
    setWorkerId(next);
    setEngineId(null);
    setResolveClientId(null);
    setResolvedReference("");
    setSelectedVariantId(null);
    resetPreflight();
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

  async function checkFit() {
    if (!workerId || !trimmedReference || pendingAction || contextInvalid) return;
    if (beyondTrained && !experimental) return;
    const clientId = crypto.randomUUID();
    setPendingAction("preflight");
    const queued = await queueCommand(
      workerId,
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
    if (queued) setPreflightClientId(clientId);
    setPendingAction(null);
  }

  const pullBlockedReason = pullBlockedReasonFor({
    workerId,
    reference: trimmedReference,
    engine: effectiveEngine,
    needsVariant: variants.length > 0 && !effectiveVariantId,
    contextInvalid,
    beyondTrained,
    experimental,
    resolutionErrorCode: resolution?.errorCode,
    hasPreflight: preflight !== null,
    needsConfirmation: needsConfirmation && !pullAnyway,
  });

  async function pull() {
    if (!workerId || !effectiveEngine || pullBlockedReason || pendingAction) return;
    setPendingAction("pull");
    const queued = await queueCommand(
      workerId,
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
    setPendingAction(null);
    if (queued) {
      toast.success("Pull queued");
      onOpenChange(false);
    }
  }

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Pull model</DialogTitle>
          <DialogDescription>
            Resolve a Hugging Face or engine reference on the Worker, check the fit, then pull
            exactly the chosen variant.
          </DialogDescription>
        </DialogHeader>
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="local-ai-worker">Worker</FieldLabel>
            <Select value={workerId} onValueChange={changeWorker}>
              <SelectTrigger id="local-ai-worker">
                <SelectValue placeholder="Choose an online Worker" />
              </SelectTrigger>
              <SelectContent>
                {onlineWorkers.map((worker) => (
                  <SelectItem key={worker.workerId} value={worker.workerId}>
                    {worker.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {onlineWorkers.length === 0 ? (
              <FieldDescription>No online Worker to pull onto.</FieldDescription>
            ) : null}
          </Field>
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
          <Field>
            <FieldLabel htmlFor="local-ai-engine">Engine</FieldLabel>
            <Select
              value={effectiveEngine ?? ""}
              onValueChange={(value) => {
                setEngineId(value as LocalAiEngine);
                resetPreflight();
              }}
            >
              <SelectTrigger id="local-ai-engine">
                <SelectValue placeholder="Choose an engine" />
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
        </FieldGroup>

        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!workerId || !trimmedReference || pendingAction !== null}
            onClick={() => void resolveReference()}
          >
            {pendingAction === "resolve" ? <Spinner data-icon="inline-start" /> : null}
            Resolve
          </Button>
          {resolveClientId && !resolution ? (
            <span className="flex items-center gap-2 text-sm text-muted-foreground">
              <Spinner /> Waiting for the Worker…
            </span>
          ) : null}
        </div>

        {resolution?.errorCode ? (
          <Alert variant="destructive">
            <TriangleAlertIcon />
            <AlertTitle>Resolution failed</AlertTitle>
            <AlertDescription>
              The Worker could not resolve this reference.{" "}
              <span className="font-mono text-[13px]">{resolution.errorCode}</span>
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
              Needs {resolution.authRequired ?? "a Hugging Face token"} on the Worker machine.
            </AlertDescription>
          </Alert>
        ) : null}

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
                      {[variant.format, formatBytes(variant.sizeBytes)].filter(Boolean).join(" · ")}
                    </span>
                  </label>
                </div>
              ))}
            </RadioGroup>
          </Field>
        ) : null}

        <FieldGroup>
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
                trainedMax ? `Trained max ${trainedMax.toLocaleString("en-US")}` : "Engine default"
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
                  This engine stores models under{" "}
                  <span className="font-mono text-[13px]">{engineReport.storeRoot}</span>. An
                  override applies to this pull.
                </>
              ) : (
                "Leave empty for the engine default root."
              )}
            </FieldDescription>
          </Field>
        </FieldGroup>

        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={
              !workerId ||
              !trimmedReference ||
              contextInvalid ||
              (beyondTrained && !experimental) ||
              pendingAction !== null
            }
            onClick={() => void checkFit()}
          >
            {pendingAction === "preflight" ? <Spinner data-icon="inline-start" /> : null}
            Check fit
          </Button>
          {preflightClientId && !preflight ? (
            <span className="flex items-center gap-2 text-sm text-muted-foreground">
              <Spinner /> Waiting for the Worker…
            </span>
          ) : null}
        </div>

        {preflight ? <PreflightVerdict preflight={preflight} /> : null}

        {needsConfirmation ? (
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
          <Button
            type="button"
            disabled={pullBlockedReason !== null || pendingAction !== null}
            title={pullBlockedReason ?? undefined}
            onClick={() => void pull()}
          >
            {pendingAction === "pull" ? <Spinner data-icon="inline-start" /> : null}
            Pull model
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** First reason the Pull button is disabled, or `null` when the pull may queue. */
function pullBlockedReasonFor(input: {
  workerId: string;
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
  if (!input.workerId) return "Choose an online Worker first.";
  if (!input.reference) return "Enter a model reference first.";
  if (!input.engine) return "Choose an engine first.";
  if (input.needsVariant) return "Choose a variant first.";
  if (input.contextInvalid) {
    return "Enter a context length between 1 and 10,000,000 tokens.";
  }
  if (input.beyondTrained && !input.experimental) {
    return "Beyond the trained maximum needs the experimental acknowledgement.";
  }
  if (input.resolutionErrorCode) return `Resolution failed (${input.resolutionErrorCode}).`;
  if (!input.hasPreflight) return "Check fit before pulling.";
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
        {preflight.evidence.map((line) => (
          <span key={line} className="text-xs text-muted-foreground">
            {line}
          </span>
        ))}
        {preflight.errorCode ? (
          <span className="font-mono text-[13px]">{preflight.errorCode}</span>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}
