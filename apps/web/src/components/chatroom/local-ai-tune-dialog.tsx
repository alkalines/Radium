import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import type { LocalAiCommandPayload } from "contracts/local-ai/contract";
import {
  isLoopbackHost,
  LOCAL_AI_CAPABILITIES,
  localAiProfileFieldError,
  type LocalAiEngine,
  type LocalAiResidency,
  type LocalAiResidentBudget,
  type LocalAiTuningProfile,
} from "contracts/local-ai/profiles";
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
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { useTRPC } from "@/lib/use-trpc";
import type { QueueLocalAiCommand } from "./local-ai-pull-dialog";
import { engineDisplayName, formatContextLength } from "./local-ai-preflight";

/** Shared optional profile fields every engine may carry (contracts `profileFields`). */
type BaseFields = {
  contextLength?: number;
  storeRoot?: string;
  bindHost?: string;
  bindPort?: number;
  nonLoopbackOptIn?: true;
  kvCacheDtype?: string;
  device?: string;
  residency?: LocalAiResidency;
  residentBudget?: LocalAiResidentBudget;
};

type ResidencyMode = "" | "manual" | "on_demand";

/** Parses one optional bounded integer field; blank is unset, anything else must be in range. */
function parseBoundedInt(
  input: string,
  field: string,
  min: number,
  max: number,
): { value: number | undefined; error: string | null } {
  const trimmed = input.trim();
  if (!trimmed) return { value: undefined, error: null };
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < min || value > max) {
    return { value: undefined, error: `Invalid tuning profile field: ${field}.` };
  }
  return { value, error: null };
}

/**
 * Tuning form for one engine (and optionally one model on it): common fields plus the engine's
 * own knobs, validated by the contracts schema at save time and again on the Worker. Saving
 * stores the desired profile and queues a signed `retune` command carrying the same profile;
 * the profile applies on the Worker's next engine (re)start.
 */
export function LocalAiTuneDialog({
  workspaceId,
  workerId,
  workerName,
  engine,
  modelId,
  modelName,
  initialProfile,
  currentContextLength,
  queueCommand,
  onOpenChange,
}: {
  workspaceId?: string;
  workerId: string;
  workerName: string;
  engine: LocalAiEngine;
  modelId?: string;
  modelName?: string;
  initialProfile?: LocalAiTuningProfile;
  currentContextLength?: number;
  queueCommand: QueueLocalAiCommand;
  onOpenChange: (open: boolean) => void;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const saveProfile = useMutation(
    trpc.workers.localAi.saveProfile.mutationOptions({
      onSuccess: () => queryClient.invalidateQueries(trpc.workers.localAi.pathFilter()),
    }),
  );

  const initialContext = initialProfile?.contextLength ?? currentContextLength;
  const [contextInput, setContextInput] = useState(() =>
    initialContext !== undefined ? String(initialContext) : "",
  );
  const [storeRoot, setStoreRoot] = useState(initialProfile?.storeRoot ?? "");
  const [bindHost, setBindHost] = useState(initialProfile?.bindHost ?? "");
  const [bindPortInput, setBindPortInput] = useState(() =>
    initialProfile?.bindPort !== undefined ? String(initialProfile.bindPort) : "",
  );
  const [nonLoopbackOptIn, setNonLoopbackOptIn] = useState(
    initialProfile?.nonLoopbackOptIn === true,
  );
  const [kvCacheDtype, setKvCacheDtype] = useState(initialProfile?.kvCacheDtype ?? "");
  const [device, setDevice] = useState(initialProfile?.device ?? "");
  const [residencyMode, setResidencyMode] = useState<ResidencyMode>(
    initialProfile?.residency?.mode ?? "",
  );
  const [idleTtlInput, setIdleTtlInput] = useState(() =>
    initialProfile?.residency?.idleTtlSeconds !== undefined
      ? String(initialProfile.residency.idleTtlSeconds)
      : "",
  );
  const [maxModelsInput, setMaxModelsInput] = useState(() =>
    initialProfile?.residentBudget?.maxModels !== undefined
      ? String(initialProfile.residentBudget.maxModels)
      : "",
  );
  const [image, setImage] = useState(() =>
    initialProfile?.engine === "vllm-docker" ? (initialProfile.image ?? "") : "",
  );
  const [gpuFlagsInput, setGpuFlagsInput] = useState(() =>
    initialProfile?.engine === "vllm-docker" ? (initialProfile.gpuFlags ?? []).join(", ") : "",
  );
  const [maxNumSeqsInput, setMaxNumSeqsInput] = useState(() =>
    initialProfile?.engine === "vllm-docker" && initialProfile.maxNumSeqs !== undefined
      ? String(initialProfile.maxNumSeqs)
      : "",
  );
  const [keepAlive, setKeepAlive] = useState(() =>
    initialProfile?.engine === "ollama" ? (initialProfile.keepAlive ?? "") : "",
  );
  const declaration = initialProfile?.engine === "custom-image" ? initialProfile.declaration : null;
  const [declarationId, setDeclarationId] = useState(declaration?.id ?? "");
  const [declarationImage, setDeclarationImage] = useState(declaration?.image ?? "");
  const [declarationArgv, setDeclarationArgv] = useState(() =>
    (declaration?.argv ?? []).join("\n"),
  );
  const [declarationPortInput, setDeclarationPortInput] = useState(() =>
    declaration ? String(declaration.port) : "",
  );
  const [declarationHealthPath, setDeclarationHealthPath] = useState(declaration?.healthPath ?? "");
  const [declarationCapabilities, setDeclarationCapabilities] = useState(() =>
    (declaration?.capabilities ?? []).join(", "),
  );
  const [declarationEnvNames, setDeclarationEnvNames] = useState(() =>
    (declaration?.envNames ?? []).join(", "),
  );
  const [declarationEndpointKind, setDeclarationEndpointKind] = useState(
    declaration?.endpointKind ?? "custom",
  );
  const [saveError, setSaveError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const nonLoopback = bindHost.trim() !== "" && !isLoopbackHost(bindHost);
  const contextNumber = contextInput.trim() === "" ? null : Number(contextInput);
  const contextDrift =
    currentContextLength !== undefined &&
    contextNumber !== null &&
    Number.isInteger(contextNumber) &&
    contextNumber !== currentContextLength;

  /** Assembles the typed per-engine profile from the form, or the first field error. */
  function buildProfile(): { profile: LocalAiTuningProfile } | { error: string } {
    const context = parseBoundedInt(contextInput, "contextLength", 1, 10_000_000);
    if (context.error) return { error: context.error };
    const bindPort = parseBoundedInt(bindPortInput, "bindPort", 1, 65_535);
    if (bindPort.error) return { error: bindPort.error };
    const idleTtl = parseBoundedInt(idleTtlInput, "residency.idleTtlSeconds", 0, 604_800);
    if (idleTtl.error) return { error: idleTtl.error };
    const maxModels = parseBoundedInt(maxModelsInput, "residentBudget.maxModels", 1, 1024);
    if (maxModels.error) return { error: maxModels.error };

    const base: BaseFields = {};
    if (context.value !== undefined) base.contextLength = context.value;
    if (storeRoot.trim()) base.storeRoot = storeRoot.trim();
    if (bindHost.trim()) base.bindHost = bindHost.trim();
    if (bindPort.value !== undefined) base.bindPort = bindPort.value;
    if (nonLoopbackOptIn && nonLoopback) base.nonLoopbackOptIn = true;
    if (kvCacheDtype.trim()) base.kvCacheDtype = kvCacheDtype.trim();
    if (device.trim()) base.device = device.trim();
    if (residencyMode === "manual") base.residency = { mode: "manual" };
    if (residencyMode === "on_demand") {
      base.residency =
        idleTtl.value !== undefined
          ? { mode: "on_demand", idleTtlSeconds: idleTtl.value }
          : { mode: "on_demand" };
    }
    if (modelId === undefined && maxModels.value !== undefined) {
      base.residentBudget = { maxModels: maxModels.value };
    }

    switch (engine) {
      case "vllm-docker": {
        const maxNumSeqs = parseBoundedInt(maxNumSeqsInput, "maxNumSeqs", 1, 4096);
        if (maxNumSeqs.error) return { error: maxNumSeqs.error };
        const gpuFlags = gpuFlagsInput
          .split(",")
          .map((flag) => flag.trim())
          .filter(Boolean);
        return {
          profile: {
            engine,
            ...base,
            ...(image.trim() ? { image: image.trim() } : {}),
            ...(gpuFlags.length > 0 ? { gpuFlags } : {}),
            ...(maxNumSeqs.value !== undefined ? { maxNumSeqs: maxNumSeqs.value } : {}),
          },
        };
      }
      case "ollama":
        return {
          profile: {
            engine,
            ...base,
            ...(keepAlive.trim() ? { keepAlive: keepAlive.trim() } : {}),
          },
        };
      case "custom-image": {
        const port = parseBoundedInt(declarationPortInput, "declaration.port", 1, 65_535);
        if (
          port.error ||
          port.value === undefined ||
          !declarationId.trim() ||
          !declarationImage.trim() ||
          !declarationHealthPath.trim()
        ) {
          return { error: "Invalid tuning profile field: declaration." };
        }
        const capabilities = declarationCapabilities
          .split(",")
          .map((entry) => entry.trim())
          .filter((entry): entry is (typeof LOCAL_AI_CAPABILITIES)[number] =>
            (LOCAL_AI_CAPABILITIES as readonly string[]).includes(entry),
          );
        if (capabilities.length === 0) {
          return { error: "Invalid tuning profile field: declaration.capabilities." };
        }
        return {
          profile: {
            engine,
            ...base,
            declaration: {
              id: declarationId.trim(),
              image: declarationImage.trim(),
              argv: declarationArgv
                .split("\n")
                .map((line) => line.trim())
                .filter(Boolean),
              port: port.value,
              healthPath: declarationHealthPath.trim(),
              capabilities,
              envNames: declarationEnvNames
                .split(",")
                .map((entry) => entry.trim())
                .filter(Boolean),
              endpointKind:
                declarationEndpointKind === "openai-compatible" ? "openai-compatible" : "custom",
            },
          },
        };
      }
      case "docker-model-runner":
        return { profile: { engine, ...base } };
      case "hipfire":
        return { profile: { engine, ...base } };
    }
  }

  async function save() {
    if (!workspaceId || pending) return;
    const built = buildProfile();
    if ("error" in built) {
      setSaveError(built.error);
      return;
    }
    const fieldError = localAiProfileFieldError(built.profile);
    if (fieldError) {
      setSaveError(`Invalid tuning profile field: ${fieldError}.`);
      return;
    }
    setPending(true);
    setSaveError(null);
    try {
      await saveProfile.mutateAsync({
        workspace: workspaceId,
        workerId,
        engine,
        ...(modelId ? { modelId } : {}),
        profile: built.profile,
      });
      const command: LocalAiCommandPayload = {
        kind: "retune",
        profile: built.profile,
        ...(modelId ? { modelId } : {}),
      };
      const queued = await queueCommand(workerId, command, { engine });
      if (!queued) {
        setSaveError("Profile saved, but queuing the retune command failed (see above).");
        return;
      }
      toast.success(
        modelId
          ? `Saved tuning for ${modelName ?? modelId}.`
          : `Saved ${engineDisplayName(engine)} tuning.`,
      );
      onOpenChange(false);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "Could not save the tuning profile.");
    } finally {
      setPending(false);
    }
  }

  const title = modelId ? `Tune ${modelName ?? modelId}` : `Tune ${engineDisplayName(engine)}`;

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            Saved for {workerName} and applied on the next engine (re)start. The Worker validates
            the profile again before applying it.
          </DialogDescription>
        </DialogHeader>
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="local-ai-tune-context">Context length (tokens)</FieldLabel>
            <Input
              id="local-ai-tune-context"
              type="number"
              min={1}
              max={10_000_000}
              inputMode="numeric"
              className="tabular-nums"
              placeholder="Engine default"
              value={contextInput}
              disabled={pending}
              onChange={(event) => setContextInput(event.target.value)}
            />
            {contextDrift ? (
              <FieldDescription>
                Saved profile differs from running ({formatContextLength(currentContextLength)}).
              </FieldDescription>
            ) : null}
          </Field>
          <Field>
            <FieldLabel htmlFor="local-ai-tune-store-root">Store root</FieldLabel>
            <Input
              id="local-ai-tune-store-root"
              className="font-mono"
              placeholder="Engine default"
              value={storeRoot}
              disabled={pending}
              onChange={(event) => setStoreRoot(event.target.value)}
            />
            <FieldDescription>Governs future pulls on {workerName}.</FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor="local-ai-tune-bind-host">Bind host</FieldLabel>
            <Input
              id="local-ai-tune-bind-host"
              className="font-mono"
              placeholder="127.0.0.1"
              value={bindHost}
              disabled={pending}
              onChange={(event) => setBindHost(event.target.value)}
            />
          </Field>
          {nonLoopback ? (
            <Field orientation="horizontal">
              <Checkbox
                id="local-ai-tune-non-loopback"
                checked={nonLoopbackOptIn}
                onCheckedChange={(value) => setNonLoopbackOptIn(value === true)}
              />
              <FieldLabel htmlFor="local-ai-tune-non-loopback" className="font-normal">
                Bind beyond loopback (owner opt-in; local engine APIs are usually unauthenticated)
              </FieldLabel>
            </Field>
          ) : null}
          <Field>
            <FieldLabel htmlFor="local-ai-tune-bind-port">Bind port</FieldLabel>
            <Input
              id="local-ai-tune-bind-port"
              type="number"
              min={1}
              max={65_535}
              inputMode="numeric"
              className="tabular-nums"
              value={bindPortInput}
              disabled={pending}
              onChange={(event) => setBindPortInput(event.target.value)}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="local-ai-tune-device">Device</FieldLabel>
            <Input
              id="local-ai-tune-device"
              className="font-mono"
              placeholder="Engine default"
              value={device}
              disabled={pending}
              onChange={(event) => setDevice(event.target.value)}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="local-ai-tune-kv">KV cache dtype</FieldLabel>
            <Input
              id="local-ai-tune-kv"
              className="font-mono"
              placeholder="Engine default"
              value={kvCacheDtype}
              disabled={pending}
              onChange={(event) => setKvCacheDtype(event.target.value)}
            />
          </Field>

          {engine === "vllm-docker" ? (
            <>
              <Field>
                <FieldLabel htmlFor="local-ai-tune-image">Image</FieldLabel>
                <Input
                  id="local-ai-tune-image"
                  className="font-mono"
                  value={image}
                  disabled={pending}
                  onChange={(event) => setImage(event.target.value)}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="local-ai-tune-gpu-flags">
                  GPU flags (comma-separated)
                </FieldLabel>
                <Input
                  id="local-ai-tune-gpu-flags"
                  className="font-mono"
                  value={gpuFlagsInput}
                  disabled={pending}
                  onChange={(event) => setGpuFlagsInput(event.target.value)}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="local-ai-tune-max-seqs">Max concurrent sequences</FieldLabel>
                <Input
                  id="local-ai-tune-max-seqs"
                  type="number"
                  min={1}
                  max={4096}
                  inputMode="numeric"
                  className="tabular-nums"
                  value={maxNumSeqsInput}
                  disabled={pending}
                  onChange={(event) => setMaxNumSeqsInput(event.target.value)}
                />
              </Field>
            </>
          ) : null}

          {engine === "ollama" ? (
            <Field>
              <FieldLabel htmlFor="local-ai-tune-keep-alive">Keep alive</FieldLabel>
              <Input
                id="local-ai-tune-keep-alive"
                className="font-mono"
                placeholder="Engine default"
                value={keepAlive}
                disabled={pending}
                onChange={(event) => setKeepAlive(event.target.value)}
              />
            </Field>
          ) : null}

          <FieldSet>
            <FieldLegend>Residency</FieldLegend>
            <Field>
              <FieldLabel htmlFor="local-ai-tune-residency">Mode</FieldLabel>
              <Select
                value={residencyMode}
                onValueChange={(value) => setResidencyMode(value as ResidencyMode)}
              >
                <SelectTrigger id="local-ai-tune-residency">
                  <SelectValue placeholder="Engine default" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="manual">Manual (pinned)</SelectItem>
                  <SelectItem value="on_demand">On-demand</SelectItem>
                </SelectContent>
              </Select>
            </Field>
            <Field>
              <FieldLabel htmlFor="local-ai-tune-idle-ttl">Idle TTL (seconds)</FieldLabel>
              <Input
                id="local-ai-tune-idle-ttl"
                type="number"
                min={0}
                max={604_800}
                inputMode="numeric"
                className="tabular-nums"
                value={idleTtlInput}
                disabled={pending || residencyMode !== "on_demand"}
                onChange={(event) => setIdleTtlInput(event.target.value)}
              />
            </Field>
            {modelId === undefined ? (
              <Field>
                <FieldLabel htmlFor="local-ai-tune-max-models">Max resident models</FieldLabel>
                <Input
                  id="local-ai-tune-max-models"
                  type="number"
                  min={1}
                  max={1024}
                  inputMode="numeric"
                  className="tabular-nums"
                  value={maxModelsInput}
                  disabled={pending}
                  onChange={(event) => setMaxModelsInput(event.target.value)}
                />
                <FieldDescription>
                  Per-engine resident budget; idle non-pinned models are evicted first.
                </FieldDescription>
              </Field>
            ) : null}
          </FieldSet>

          {engine === "custom-image" ? (
            <FieldSet>
              <FieldLegend>Custom image declaration</FieldLegend>
              <Field>
                <FieldLabel htmlFor="local-ai-decl-id">Declaration ID</FieldLabel>
                <Input
                  id="local-ai-decl-id"
                  className="font-mono"
                  value={declarationId}
                  disabled={pending}
                  onChange={(event) => setDeclarationId(event.target.value)}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="local-ai-decl-image">Image</FieldLabel>
                <Input
                  id="local-ai-decl-image"
                  className="font-mono"
                  value={declarationImage}
                  disabled={pending}
                  onChange={(event) => setDeclarationImage(event.target.value)}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="local-ai-decl-argv">
                  Command arguments (one per line)
                </FieldLabel>
                <Textarea
                  id="local-ai-decl-argv"
                  rows={3}
                  className="font-mono"
                  value={declarationArgv}
                  disabled={pending}
                  onChange={(event) => setDeclarationArgv(event.target.value)}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="local-ai-decl-port">Loopback port</FieldLabel>
                <Input
                  id="local-ai-decl-port"
                  type="number"
                  min={1}
                  max={65_535}
                  inputMode="numeric"
                  className="tabular-nums"
                  value={declarationPortInput}
                  disabled={pending}
                  onChange={(event) => setDeclarationPortInput(event.target.value)}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="local-ai-decl-health">Health path</FieldLabel>
                <Input
                  id="local-ai-decl-health"
                  className="font-mono"
                  value={declarationHealthPath}
                  disabled={pending}
                  onChange={(event) => setDeclarationHealthPath(event.target.value)}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="local-ai-decl-caps">Capabilities (comma-separated)</FieldLabel>
                <Input
                  id="local-ai-decl-caps"
                  className="font-mono"
                  placeholder="chat, ocr"
                  value={declarationCapabilities}
                  disabled={pending}
                  onChange={(event) => setDeclarationCapabilities(event.target.value)}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="local-ai-decl-env">
                  Env var names (comma-separated, values stay on the machine)
                </FieldLabel>
                <Input
                  id="local-ai-decl-env"
                  className="font-mono"
                  value={declarationEnvNames}
                  disabled={pending}
                  onChange={(event) => setDeclarationEnvNames(event.target.value)}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="local-ai-decl-kind">Endpoint kind</FieldLabel>
                <Select value={declarationEndpointKind} onValueChange={setDeclarationEndpointKind}>
                  <SelectTrigger id="local-ai-decl-kind">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="custom">Custom</SelectItem>
                    <SelectItem value="openai-compatible">OpenAI-compatible</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
            </FieldSet>
          ) : null}
        </FieldGroup>
        {saveError ? (
          <p role="alert" className="pt-4 text-sm text-destructive">
            {saveError}
          </p>
        ) : null}
        <DialogFooter className="pt-4">
          <Button variant="outline" disabled={pending} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button disabled={pending || !workspaceId} onClick={() => void save()}>
            {pending ? <Spinner data-icon="inline-start" /> : null}
            Save tuning
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
