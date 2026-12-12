import { useEffect, useState } from "react";
import { ChevronDownIcon } from "lucide-react";

import {
  isLoopbackHost,
  localAiProfileFieldError,
  type CustomImageDeclaration,
  type LocalAiEngine,
  type LocalAiResidency,
  type LocalAiResidentBudget,
  type LocalAiTuningProfile,
} from "contracts/local-ai/profiles";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Slider } from "@/components/ui/slider";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { LocalAiFitMeter } from "./local-ai-meter";
import {
  concurrencyCue,
  configFieldsFor,
  effectiveKvCacheDtype,
  estimateFootprint,
  formatBytes,
  formatContextLength,
  hipfireTagDefaultContextLength,
  kvCacheDtypeValuesFor,
  loadFit,
  migrateLaunchSwitches,
  normalizeKvCacheDtypeFor,
  REASONING_PARSERS,
  TOOL_CALL_PARSERS,
  sizingContextFor,
  sizingTrainedContextFor,
  type GpuDeviceFigure,
  type GpuDistributionMethod,
  type LoadDistribution,
  type LoadFit,
  type LocalAiHardwareFigures,
} from "./local-ai-preflight";

/** Parse one optional bounded integer field; blank is unset, anything else must be in range. */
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
    return { value: undefined, error: `Invalid field: ${field}.` };
  }
  return { value, error: null };
}

type ResidencyMode = "" | "manual" | "on_demand";

/**
 * The form's current draft, reported upward for wizard chrome: the profile it would save
 * (`null` while a field is invalid), the live fit behind the Review step's meter, and the
 * blocking error if any.
 */
export interface LocalAiConfigDraft {
  profile: LocalAiTuningProfile | null;
  fit?: LoadFit;
  error: string | null;
}

/**
 * Configuration for one model (or, with `scope="engine"`, the engine defaults): only the fields
 * this engine actually applies, with the footprint estimate recomputed live at the chosen
 * context and GPU selection. Model scope splits primary load-time choices (context, KV dtype,
 * distribution, fit) from an Advanced Options collapsible holding the secondary knobs. Saving
 * stores the desired profile and queues the same signed `retune` command the old tune dialog
 * used; the profile applies on the next engine (re)start.
 */
export function LocalAiModelConfig({
  scope,
  engine,
  modelId,
  workerName,
  initialProfile,
  currentContextLength,
  trainedMaxContext,
  weightsBytes,
  measuredFootprintBytes,
  kv,
  kvCacheDtype: reportedKvCacheDtype,
  declaration,
  hardware,
  activeRequests,
  waitingRequests,
  maxConcurrent,
  disabled,
  submitLabel,
  hideSubmit,
  submitRef,
  onDraftChange,
  onSave,
  onSaved,
}: {
  scope: "model" | "engine";
  engine: LocalAiEngine;
  /** The model's engine-native id, when the form configures one model (Hipfire tag-family sizing). */
  modelId?: string;
  workerName: string;
  initialProfile?: LocalAiTuningProfile;
  currentContextLength?: number;
  trainedMaxContext?: number;
  weightsBytes?: number;
  /** This instance's engine-measured non-KV footprint from its last start, when reported. */
  measuredFootprintBytes?: number;
  kv?: { layers: number; kvHeads: number; headDim: number };
  /** KV cache mode/dtype the engine itself reported for this model, when it reports one. */
  kvCacheDtype?: string;
  /** Custom-image declaration carried on the model report, round-tripped on save. */
  declaration?: CustomImageDeclaration;
  hardware?: LocalAiHardwareFigures;
  /** Live serving load for this model, where its engine reports it (concurrency cue/pips). */
  activeRequests?: number;
  waitingRequests?: number;
  /** Configured capacity currently in effect, where the profile set it. */
  maxConcurrent?: number;
  disabled?: boolean;
  /** Button label for the save action; load flows pass "Save & load". */
  submitLabel?: string;
  /** Hide the built-in submit button (wizard footers submit through `submitRef` instead). */
  hideSubmit?: boolean;
  /** Receives the form's save action so external wizard chrome can submit it. */
  submitRef?: { current: (() => void) | null };
  /** Reports every draft change upward (wizard Review steps summarize from this). */
  onDraftChange?: (draft: LocalAiConfigDraft) => void;
  /** Resolves `null` on success or an error message to show inline. */
  onSave: (profile: LocalAiTuningProfile) => Promise<string | null>;
  /** Runs after a successful save (load dialogs queue the load here). */
  onSaved?: () => void;
}) {
  const saved = initialProfile?.engine === engine ? initialProfile : undefined;
  const fields = configFieldsFor[engine];
  // A custom declaration without a {context} token never consumes a context choice.
  const contextApplies =
    fields.context &&
    (engine !== "custom-image" ||
      (declaration?.argv ?? []).some((token) => token.includes("{context}")));

  const initialContext = saved?.contextLength ?? currentContextLength;
  const [contextInput, setContextInput] = useState(() =>
    initialContext !== undefined ? String(initialContext) : "",
  );
  const [experimental, setExperimental] = useState(false);
  // A legacy saved spelling (`fp16`, `q4_0`, …) opens in its normalized valid form, so the
  // next save migrates it visibly instead of re-saving a value vLLM refuses at launch.
  const [kvCacheDtype, setKvCacheDtype] = useState(() =>
    normalizeKvCacheDtypeFor(engine, saved?.kvCacheDtype),
  );
  const [device, setDevice] = useState(saved?.device ?? "");
  const [image, setImage] = useState(
    saved !== undefined &&
      (saved.engine === "vllm-docker" || saved.engine === "ollama" || saved.engine === "hipfire")
      ? (saved.image ?? "")
      : "",
  );
  const [gpuFlagsInput, setGpuFlagsInput] = useState(() =>
    saved?.engine === "vllm-docker" ? (saved.gpuFlags ?? []).join(", ") : "",
  );
  // Hand-typed copies of the launch-switch flags in a saved profile open in their Advanced
  // Options switches instead of duplicated here, so the next save migrates them visibly.
  const migratedSwitches = migrateLaunchSwitches(
    saved?.engine === "vllm-docker"
      ? {
          disableExtensibleKvCache: saved.disableExtensibleKvCache,
          enforceEager: saved.enforceEager,
          reasoningParser: saved.reasoningParser,
          toolCallParser: saved.toolCallParser,
          extraArgs: saved.extraArgs,
        }
      : {},
  );
  const [extraArgsInput, setExtraArgsInput] = useState(() =>
    saved?.engine === "vllm-docker" ? migratedSwitches.extraArgs.join("\n") : "",
  );
  const [maxNumSeqsInput, setMaxNumSeqsInput] = useState(() =>
    saved?.engine === "vllm-docker" && saved.maxNumSeqs !== undefined
      ? String(saved.maxNumSeqs)
      : "",
  );
  const [keepAlive, setKeepAlive] = useState(
    saved?.engine === "ollama" ? (saved.keepAlive ?? "") : "",
  );
  const [idleTimeoutInput, setIdleTimeoutInput] = useState(() =>
    saved?.engine === "hipfire" && saved.idleTimeoutSeconds !== undefined
      ? String(saved.idleTimeoutSeconds)
      : "",
  );
  const [runMode, setRunMode] = useState<"binary" | "docker">(
    saved?.engine === "ollama" || saved?.engine === "hipfire"
      ? (saved.runMode ?? "binary")
      : "binary",
  );
  const [residencyMode, setResidencyMode] = useState<ResidencyMode>(saved?.residency?.mode ?? "");
  const [idleTtlInput, setIdleTtlInput] = useState(() =>
    saved?.residency?.idleTtlSeconds !== undefined ? String(saved.residency.idleTtlSeconds) : "",
  );
  const [storeRoot, setStoreRoot] = useState(saved?.storeRoot ?? "");
  const [bindHost, setBindHost] = useState(saved?.bindHost ?? "");
  const [bindPortInput, setBindPortInput] = useState(() =>
    saved?.bindPort !== undefined ? String(saved.bindPort) : "",
  );
  const [nonLoopbackOptIn, setNonLoopbackOptIn] = useState(saved?.nonLoopbackOptIn === true);
  const [maxModelsInput, setMaxModelsInput] = useState(() =>
    saved?.residentBudget?.maxModels !== undefined ? String(saved.residentBudget.maxModels) : "",
  );
  const [saveError, setSaveError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  // GPU distribution (vLLM): devices the Worker enumerated are selected by checkbox; without
  // per-device figures the owner names a count by hand and the fit reads the aggregate.
  const savedVllm = saved?.engine === "vllm-docker" ? saved : undefined;
  const savedGpuCount = Math.max(
    savedVllm?.tensorParallelSize ?? 1,
    savedVllm?.pipelineParallelSize ?? 1,
    1,
  );
  const knownDevices = (hardware?.devices ?? []).filter(
    (device) => device.vramTotalBytes !== undefined,
  );
  const [distributionMethod, setDistributionMethod] = useState<"tensor" | "pipeline">(
    (savedVllm?.pipelineParallelSize ?? 1) > (savedVllm?.tensorParallelSize ?? 1)
      ? "pipeline"
      : "tensor",
  );
  const [selectedGpuIndexes, setSelectedGpuIndexes] = useState<number[]>(() =>
    knownDevices.length === 0
      ? []
      : knownDevices.slice(0, Math.min(savedGpuCount, knownDevices.length)).map((d) => d.index),
  );
  const [manualGpuCountInput, setManualGpuCountInput] = useState(String(savedGpuCount));
  const [gpuMemoryUtilization, setGpuMemoryUtilization] = useState<number | undefined>(
    savedVllm?.gpuMemoryUtilization,
  );
  const [kvCacheMemoryBytesInput, setKvCacheMemoryBytesInput] = useState(() =>
    savedVllm?.kvCacheMemoryBytes !== undefined ? String(savedVllm.kvCacheMemoryBytes) : "",
  );
  // Executing a repository's custom code is a deliberate choice: turning the switch on asks
  // first (the confirmation below); turning it off never does.
  const [trustRemoteCode, setTrustRemoteCode] = useState(savedVllm?.trustRemoteCode === true);
  const [trustConfirmOpen, setTrustConfirmOpen] = useState(false);
  // Launch-behaviour switches: classic KV sizing on by Radium default, eager off (upstream).
  const [disableExtensibleKvCache, setDisableExtensibleKvCache] = useState(
    migratedSwitches.disableExtensibleKvCache,
  );
  const [enforceEager, setEnforceEager] = useState(migratedSwitches.enforceEager);
  // Reasoning separation: "" is the engine default (no parser flag, thinking stays inline).
  const [reasoningParser, setReasoningParser] = useState(migratedSwitches.reasoningParser ?? "");
  // Structured tool calls: "" passes neither auto-tool-choice flag.
  const [toolCallParser, setToolCallParser] = useState(migratedSwitches.toolCallParser ?? "");

  function onTrustRemoteCodeChange(checked: boolean) {
    if (checked) {
      setTrustConfirmOpen(true);
      return;
    }
    setTrustRemoteCode(false);
  }

  const busy = pending || disabled === true;
  const nonLoopback = bindHost.trim() !== "" && !isLoopbackHost(bindHost);
  const contextNumber = contextInput.trim() === "" ? null : Number(contextInput);
  const contextValid =
    contextNumber !== null && Number.isInteger(contextNumber) && contextNumber >= 1;
  const beyondTrained =
    contextApplies &&
    contextValid &&
    trainedMaxContext !== undefined &&
    contextNumber > trainedMaxContext;
  // Engines with no context knob never produce a chosen context; their estimate sizes at the
  // served context, else the trained maximum (labelled by the fit breakdown), instead of
  // collapsing to the weights-only lower bound whenever KV evidence exists.
  const sizingContextLength = sizingContextFor({
    chosenContextLength: contextApplies && contextValid ? contextNumber : undefined,
    servedContextLength: currentContextLength,
    trainedMaxContext: sizingTrainedContextFor(engine, trainedMaxContext, modelId),
  });
  // The slider's upper bound: the trained maximum where known; Hipfire models whose
  // facts carry none still get a usable slider bounded by Hipfire's own tag-family
  // default (and anything already served), never an unbounded one.
  const sliderMaxContext =
    trainedMaxContext ??
    (engine === "hipfire"
      ? Math.max(hipfireTagDefaultContextLength(modelId), currentContextLength ?? 0)
      : undefined);
  const estimate = estimateFootprint({
    weightsBytes,
    measuredFootprintBytes,
    kv,
    contextLength: sizingContextLength,
    // The form's own dtype choice (vLLM) wins, then the engine-reported mode, then the
    // engine's documented default (Hipfire's 8-bit KV) — never an unexamined generic.
    kvCacheDtype:
      kvCacheDtype.trim() || effectiveKvCacheDtype(engine, undefined, reportedKvCacheDtype),
  });
  const manualGpuCount = (() => {
    const parsed = Number(manualGpuCountInput);
    return Number.isInteger(parsed) && parsed >= 1 && parsed <= 256 ? parsed : 1;
  })();
  const gpuCount =
    knownDevices.length > 0 ? Math.max(1, selectedGpuIndexes.length) : manualGpuCount;
  const effectiveMethod: GpuDistributionMethod = gpuCount > 1 ? distributionMethod : "single";
  const distribution: LoadDistribution = {
    method: effectiveMethod,
    gpuIndexes: knownDevices.length > 0 ? selectedGpuIndexes : [],
    ...(knownDevices.length > 0 ? {} : { manualCount: gpuCount }),
  };
  // An explicit KV cache size overrides utilization sizing when the engine launches, so the
  // fit budgets by utilization only while no explicit size is being saved.
  const fit =
    scope === "model"
      ? loadFit({
          estimate,
          hardware,
          distribution,
          gpuMemoryUtilization:
            kvCacheMemoryBytesInput.trim() === "" ? gpuMemoryUtilization : undefined,
        })
      : undefined;

  /** Select a reported GPU for the distribution, keeping at least one selected. */
  function toggleGpu(index: number, checked: boolean) {
    setSelectedGpuIndexes((previous) => {
      const next = checked
        ? [...previous, index].sort((a, b) => a - b)
        : previous.filter((entry) => entry !== index);
      return next.length > 0 ? next : previous;
    });
  }
  const seqsNumber = maxNumSeqsInput.trim() === "" ? null : Number(maxNumSeqsInput);
  const seqsValid = seqsNumber !== null && Number.isInteger(seqsNumber) && seqsNumber >= 1;
  const loadCue = concurrencyCue({
    activeRequests,
    waitingRequests,
    maxConcurrent: seqsValid ? seqsNumber : maxConcurrent,
  });
  const slotPips = Array.from(
    { length: Math.min(seqsValid ? seqsNumber : (maxConcurrent ?? 0), 32) },
    (_, index) => index,
  );

  function buildProfile(): { profile: LocalAiTuningProfile } | { error: string } {
    const context = parseBoundedInt(contextInput, "contextLength", 1, 10_000_000);
    if (context.error) return { error: context.error };
    const bindPort = parseBoundedInt(bindPortInput, "bindPort", 1, 65_535);
    if (bindPort.error) return { error: bindPort.error };
    const idleTtl = parseBoundedInt(idleTtlInput, "residency.idleTtlSeconds", 0, 604_800);
    if (idleTtl.error) return { error: idleTtl.error };
    const maxModels = parseBoundedInt(maxModelsInput, "residentBudget.maxModels", 1, 1024);
    if (maxModels.error) return { error: maxModels.error };
    const maxNumSeqs = parseBoundedInt(maxNumSeqsInput, "maxNumSeqs", 1, 4096);
    if (maxNumSeqs.error) return { error: maxNumSeqs.error };
    const idleTimeout = parseBoundedInt(idleTimeoutInput, "idleTimeoutSeconds", 0, 86_400);
    if (idleTimeout.error) return { error: idleTimeout.error };
    const kvCacheMemoryBytes = parseBoundedInt(
      kvCacheMemoryBytesInput,
      "kvCacheMemoryBytes",
      1,
      1_099_511_627_776,
    );
    if (kvCacheMemoryBytes.error) return { error: kvCacheMemoryBytes.error };

    let residency: LocalAiResidency | undefined;
    if (residencyMode === "manual") residency = { mode: "manual" };
    if (residencyMode === "on_demand") {
      residency =
        idleTtl.value !== undefined
          ? { mode: "on_demand", idleTtlSeconds: idleTtl.value }
          : { mode: "on_demand" };
    }
    let residentBudget: LocalAiResidentBudget | undefined;
    if (scope === "engine" && maxModels.value !== undefined) {
      residentBudget = { maxModels: maxModels.value };
    }

    const base = {
      ...(contextApplies && context.value !== undefined ? { contextLength: context.value } : {}),
      ...(scope === "engine" && storeRoot.trim() ? { storeRoot: storeRoot.trim() } : {}),
      ...(scope === "engine" && bindHost.trim() ? { bindHost: bindHost.trim() } : {}),
      ...(scope === "engine" && bindPort.value !== undefined ? { bindPort: bindPort.value } : {}),
      ...(scope === "engine" && nonLoopbackOptIn && nonLoopback
        ? { nonLoopbackOptIn: true as const }
        : {}),
      ...(fields.kvCacheDtype && kvCacheDtype.trim() && kvCacheDtype.trim() !== "auto"
        ? { kvCacheDtype: kvCacheDtype.trim() }
        : {}),
      ...(fields.device && device.trim() ? { device: device.trim() } : {}),
      ...(scope === "model" && residency ? { residency } : {}),
      ...(residentBudget ? { residentBudget } : {}),
    };

    switch (engine) {
      case "vllm-docker": {
        const gpuFlags = gpuFlagsInput
          .split(",")
          .map((flag) => flag.trim())
          .filter(Boolean);
        const extraArgs = extraArgsInput
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean);
        const reasoningParserValue = reasoningParser.trim();
        if (reasoningParserValue && !/^[a-z0-9_]+$/.test(reasoningParserValue)) {
          return {
            error:
              "Invalid field: reasoningParser must use lowercase letters, digits, and underscores.",
          };
        }
        const toolCallParserValue = toolCallParser.trim();
        if (toolCallParserValue && !/^[a-z0-9_]+$/.test(toolCallParserValue)) {
          return {
            error:
              "Invalid field: toolCallParser must use lowercase letters, digits, and underscores.",
          };
        }
        return {
          profile: {
            engine,
            ...base,
            ...(fields.image && image.trim() ? { image: image.trim() } : {}),
            ...(fields.gpuFlags && gpuFlags.length > 0 ? { gpuFlags } : {}),
            ...(fields.extraArgs && extraArgs.length > 0 ? { extraArgs } : {}),
            ...(fields.maxNumSeqs && maxNumSeqs.value !== undefined
              ? { maxNumSeqs: maxNumSeqs.value }
              : {}),
            ...(effectiveMethod === "tensor" && gpuCount > 1
              ? { tensorParallelSize: gpuCount }
              : {}),
            ...(effectiveMethod === "pipeline" && gpuCount > 1
              ? { pipelineParallelSize: gpuCount }
              : {}),
            ...(gpuMemoryUtilization !== undefined ? { gpuMemoryUtilization } : {}),
            ...(fields.kvCacheMemoryBytes && kvCacheMemoryBytes.value !== undefined
              ? { kvCacheMemoryBytes: kvCacheMemoryBytes.value }
              : {}),
            ...(fields.trustRemoteCode && trustRemoteCode
              ? { trustRemoteCode: true as const }
              : {}),
            ...(fields.disableExtensibleKvCache ? { disableExtensibleKvCache } : {}),
            ...(fields.enforceEager && enforceEager ? { enforceEager: true as const } : {}),
            ...(fields.reasoningParser && reasoningParserValue
              ? { reasoningParser: reasoningParserValue }
              : {}),
            ...(fields.toolCallParser && toolCallParserValue
              ? { toolCallParser: toolCallParserValue }
              : {}),
          },
        };
      }
      case "ollama":
        return {
          profile: {
            engine,
            ...base,
            ...(fields.keepAlive && keepAlive.trim() ? { keepAlive: keepAlive.trim() } : {}),
            ...(fields.runMode ? { runMode } : {}),
            ...(fields.image && image.trim() ? { image: image.trim() } : {}),
          },
        };
      case "custom-image": {
        if (!declaration) {
          return {
            error: "This custom model carries no declaration to save configuration against.",
          };
        }
        return { profile: { engine, ...base, declaration } };
      }
      case "hipfire":
        return {
          profile: {
            engine,
            ...base,
            ...(fields.runMode ? { runMode } : {}),
            ...(fields.image && image.trim() ? { image: image.trim() } : {}),
            ...(fields.idleTimeout && idleTimeout.value !== undefined
              ? { idleTimeoutSeconds: idleTimeout.value }
              : {}),
          },
        };
      case "docker-model-runner":
        return { profile: { engine, ...base } };
    }
  }

  async function save() {
    if (busy) return;
    if (beyondTrained && !experimental) {
      setSaveError("Beyond the trained maximum needs the experimental acknowledgement.");
      return;
    }
    const built = buildProfile();
    if ("error" in built) {
      setSaveError(built.error);
      return;
    }
    const fieldError = localAiProfileFieldError(built.profile);
    if (fieldError) {
      setSaveError(`Invalid field: ${fieldError}.`);
      return;
    }
    setPending(true);
    setSaveError(null);
    try {
      const error = await onSave(built.profile);
      if (error) {
        setSaveError(error);
        return;
      }
      // No success toast: saving closes its dialog (load flows) or leaves the saved values
      // standing in the form (defaults), and a load's outcome arrives as a notification.
      onSaved?.();
    } finally {
      setPending(false);
    }
  }

  // Wizard chrome reads the draft and submits through the ref; reporting runs after every
  // render and the consumer de-duplicates by serialized draft, so this cannot loop.
  useEffect(() => {
    if (submitRef) {
      submitRef.current = () => {
        void save();
      };
    }
    const built = buildProfile();
    let draftError: string | null = null;
    if ("error" in built) {
      draftError = built.error;
    } else if (beyondTrained && !experimental) {
      draftError = "Beyond the trained maximum needs the experimental acknowledgement.";
    }
    onDraftChange?.({
      profile: "error" in built ? null : built.profile,
      fit,
      error: draftError,
    });
  });

  const trustRemoteCodeField = (
    <Field orientation="horizontal">
      <Switch
        id="local-ai-config-trust-remote-code"
        checked={trustRemoteCode}
        disabled={busy}
        onCheckedChange={onTrustRemoteCodeChange}
      />
      <div className="flex flex-col gap-1">
        <FieldLabel htmlFor="local-ai-config-trust-remote-code">Trust remote code</FieldLabel>
        <FieldDescription>
          {trustRemoteCode
            ? `On — this repository's custom code runs inside vLLM on ${workerName}.`
            : "Allow this repository's custom modeling code to run inside vLLM."}
        </FieldDescription>
      </div>
    </Field>
  );

  const disableExtensibleKvCacheField = (
    <Field orientation="horizontal">
      <Switch
        id="local-ai-config-disable-extensible-kv-cache"
        checked={disableExtensibleKvCache}
        disabled={busy}
        onCheckedChange={(value) => setDisableExtensibleKvCache(value === true)}
      />
      <div className="flex flex-col gap-1">
        <FieldLabel htmlFor="local-ai-config-disable-extensible-kv-cache">
          Disable extensible KV cache
        </FieldLabel>
        <FieldDescription>
          {disableExtensibleKvCache
            ? "On — vLLM sizes KV the classic way, from what the budget leaves after the weights."
            : "Off — vLLM keeps its growable KV cache (its fixed safety margin can refuse tight GPUs any KV blocks)."}
        </FieldDescription>
      </div>
    </Field>
  );

  const enforceEagerField = (
    <Field orientation="horizontal">
      <Switch
        id="local-ai-config-enforce-eager"
        checked={enforceEager}
        disabled={busy}
        onCheckedChange={(value) => setEnforceEager(value === true)}
      />
      <div className="flex flex-col gap-1">
        <FieldLabel htmlFor="local-ai-config-enforce-eager">Enforce eager</FieldLabel>
        <FieldDescription>
          {enforceEager
            ? "On — vLLM skips compilation and CUDA-graph capture for this model."
            : "Skip compilation and CUDA-graph capture (slower serving; for models whose capture misbehaves)."}
        </FieldDescription>
      </div>
    </Field>
  );

  // Parser names are per-model-family plugins in floating vLLM builds (a model can ship
  // its own, e.g. `nanbeige`), so both fields are free name inputs with datalist
  // suggestions rather than closed dropdowns that rot as builds add parsers.
  const reasoningParserField = (
    <Field>
      <FieldLabel htmlFor="local-ai-config-reasoning-parser">Reasoning parser</FieldLabel>
      <Input
        id="local-ai-config-reasoning-parser"
        className="font-mono text-[13px]"
        placeholder="Engine default (thinking stays inline)"
        list="local-ai-reasoning-parsers"
        autoComplete="off"
        value={reasoningParser}
        disabled={busy}
        onChange={(event) => setReasoningParser(event.target.value)}
      />
      <datalist id="local-ai-reasoning-parsers">
        {REASONING_PARSERS.map((name) => (
          <option key={name} value={name} />
        ))}
      </datalist>
      <FieldDescription>
        Split this reasoning model&apos;s thinking from its answer so chats show them apart. Pick
        the parser for the model&apos;s family — the wrong one can swallow the answer.
      </FieldDescription>
    </Field>
  );

  const toolCallParserField = (
    <Field>
      <FieldLabel htmlFor="local-ai-config-tool-call-parser">Tool call parser</FieldLabel>
      <Input
        id="local-ai-config-tool-call-parser"
        className="font-mono text-[13px]"
        placeholder="Engine default (tool markup stays text)"
        list="local-ai-tool-call-parsers"
        autoComplete="off"
        value={toolCallParser}
        disabled={busy}
        onChange={(event) => setToolCallParser(event.target.value)}
      />
      <datalist id="local-ai-tool-call-parsers">
        {TOOL_CALL_PARSERS.map((name) => (
          <option key={name} value={name} />
        ))}
      </datalist>
      <FieldDescription>
        Parse this model&apos;s tool calls into structured calls (enables auto tool choice). Pick
        the parser for the model&apos;s family — its card names the exact one.
      </FieldDescription>
    </Field>
  );

  const idleTimeoutField = (
    <Field>
      <FieldLabel htmlFor="local-ai-config-idle-timeout">Idle unload (seconds)</FieldLabel>
      <Input
        id="local-ai-config-idle-timeout"
        type="number"
        min={0}
        max={86_400}
        inputMode="numeric"
        className="tabular-nums"
        placeholder="Hipfire default (300)"
        value={idleTimeoutInput}
        disabled={busy}
        onChange={(event) => setIdleTimeoutInput(event.target.value)}
      />
      <FieldDescription>
        Hipfire unloads the model itself after this long idle; its daemon stays up and the next
        request reloads it. 0 = never unload. Blank keeps Hipfire&apos;s own setting (300 seconds in
        an unconfigured Hipfire). Applies on the next Hipfire (re)start.
      </FieldDescription>
    </Field>
  );

  return (
    <FieldGroup>
      {scope === "model" && contextApplies ? (
        <Field>
          <FieldLabel htmlFor="local-ai-config-context">
            Context length (tokens{trainingHint(trainedMaxContext)})
          </FieldLabel>
          {sliderMaxContext !== undefined && sliderMaxContext > 1024 ? (
            <input
              aria-label="Context length slider"
              type="range"
              min={1024}
              max={sliderMaxContext}
              step={512}
              value={contextValid ? contextNumber : sliderMaxContext}
              disabled={busy}
              onChange={(event) => setContextInput(event.target.value)}
            />
          ) : null}
          <Input
            id="local-ai-config-context"
            type="number"
            min={1}
            max={10_000_000}
            inputMode="numeric"
            className="tabular-nums"
            placeholder="Engine default"
            value={contextInput}
            disabled={busy}
            onChange={(event) => setContextInput(event.target.value)}
          />
          {engine === "hipfire" ? (
            <FieldDescription>
              Sent to Hipfire at the next (re)start as its served context; blank keeps
              Hipfire&apos;s own sizing for this model.
            </FieldDescription>
          ) : null}
          {beyondTrained ? (
            <>
              <Field orientation="horizontal">
                <Checkbox
                  id="local-ai-config-experimental"
                  checked={experimental}
                  onCheckedChange={(value) => setExperimental(value === true)}
                />
                <FieldLabel htmlFor="local-ai-config-experimental" className="font-normal">
                  Use beyond-trained context (experimental rope scaling)
                </FieldLabel>
              </Field>
            </>
          ) : null}
        </Field>
      ) : null}

      {scope === "model" && fit ? (
        <div className="flex flex-col gap-1.5">
          <span
            className={cn(
              "text-[13px] tabular-nums",
              fit.verdict === "shortfall" && "text-destructive",
              fit.verdict === "spill" && "text-signal-awaiting",
              fit.verdict === "unknown" && "text-muted-foreground",
            )}
          >
            {fit.headline}
          </span>
          <LocalAiFitMeter fit={fit} />
        </div>
      ) : null}

      {scope === "model" && fields.kvCacheDtype ? (
        <Field>
          <FieldLabel htmlFor="local-ai-config-kv">KV cache dtype</FieldLabel>
          <Select value={kvCacheDtype || "auto"} onValueChange={setKvCacheDtype}>
            <SelectTrigger id="local-ai-config-kv">
              <SelectValue placeholder="Engine default" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="auto">Engine default</SelectItem>
              {kvCacheDtypeValuesFor(engine).map((value) => (
                <SelectItem key={value} value={value}>
                  {value === "fp8"
                    ? "fp8 (half the KV bytes)"
                    : value === "fwht2"
                      ? "fwht2 (packed 2-bit KV)"
                      : value}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {engine === "hipfire" ? (
            <FieldDescription>
              KV precision only — the weight quantization is the MQ variant you pulled.
            </FieldDescription>
          ) : null}
        </Field>
      ) : null}

      {scope === "model" && fields.trustRemoteCode ? trustRemoteCodeField : null}

      {scope === "model" && fields.reasoningParser ? reasoningParserField : null}

      {scope === "model" && fields.toolCallParser ? toolCallParserField : null}

      {scope === "model" && engine === "vllm-docker" ? (
        <Field>
          <FieldLabel>GPUs</FieldLabel>
          {knownDevices.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              {knownDevices.map((device) => (
                <Field key={device.index} orientation="horizontal">
                  <Checkbox
                    id={`local-ai-config-gpu-${device.index}`}
                    checked={selectedGpuIndexes.includes(device.index)}
                    disabled={busy}
                    onCheckedChange={(value) => toggleGpu(device.index, value === true)}
                  />
                  <FieldLabel
                    htmlFor={`local-ai-config-gpu-${device.index}`}
                    className="font-normal"
                  >
                    {gpuDeviceLabel(device)}{" "}
                    <span className="text-muted-foreground tabular-nums">
                      {formatBytes(device.vramTotalBytes)}
                      {device.vramUsedBytes !== undefined
                        ? ` · ${formatBytes(device.vramUsedBytes)} used`
                        : ""}
                    </span>
                  </FieldLabel>
                </Field>
              ))}
            </div>
          ) : (
            <>
              <Input
                id="local-ai-config-gpu-count"
                type="number"
                min={1}
                max={256}
                inputMode="numeric"
                className="tabular-nums"
                value={manualGpuCountInput}
                disabled={busy}
                onChange={(event) => setManualGpuCountInput(event.target.value)}
              />
              <FieldDescription>
                This Worker reports aggregate VRAM only
                {hardware?.vramBytes !== undefined ? ` (${formatBytes(hardware.vramBytes)})` : ""} —
                per-GPU names and sizes are unknown, so the count is yours to set.
              </FieldDescription>
            </>
          )}
          {gpuCount > 1 ? (
            <RadioGroup
              value={distributionMethod}
              onValueChange={(value) =>
                setDistributionMethod(value === "pipeline" ? "pipeline" : "tensor")
              }
              disabled={busy}
            >
              <div className="flex items-start gap-3">
                <RadioGroupItem id="local-ai-config-dist-tensor" value="tensor" className="mt-1" />
                <label htmlFor="local-ai-config-dist-tensor" className="flex min-w-0 flex-col">
                  <span className="text-sm font-medium">Tensor parallel</span>
                  <span className="text-xs text-muted-foreground">
                    Splits each layer across the selected GPUs; the estimate above divides evenly.
                  </span>
                </label>
              </div>
              <div className="flex items-start gap-3">
                <RadioGroupItem
                  id="local-ai-config-dist-pipeline"
                  value="pipeline"
                  className="mt-1"
                />
                <label htmlFor="local-ai-config-dist-pipeline" className="flex min-w-0 flex-col">
                  <span className="text-sm font-medium">Pipeline parallel</span>
                  <span className="text-xs text-muted-foreground">
                    Runs layers in sequence across the selected GPUs; the split is uneven.
                  </span>
                </label>
              </div>
            </RadioGroup>
          ) : null}
        </Field>
      ) : null}

      {scope === "model" && engine === "vllm-docker" ? (
        <>
          <Field>
            <FieldLabel>GPU memory utilization</FieldLabel>
            <div className="flex items-center gap-3">
              <Slider
                aria-label="GPU memory utilization"
                min={0.05}
                max={1}
                step={0.05}
                value={[gpuMemoryUtilization ?? 1]}
                disabled={busy}
                onValueChange={(values) => setGpuMemoryUtilization(values[0] ?? 1)}
                className="min-w-0 flex-1"
              />
              <span className="w-16 shrink-0 text-sm tabular-nums">
                {gpuMemoryUtilization !== undefined
                  ? `${Math.round(gpuMemoryUtilization * 100)}%`
                  : "Default"}
              </span>
            </div>
            <FieldDescription>
              Share of each selected GPU&apos;s memory vLLM may reserve. The engine fills up to this
              share — weights first, then a KV cache sized into the rest of the budget — so the card
              reads full even when the estimate is smaller. A lower share leaves the remainder
              spare. Until you move the slider, the engine default applies (current CUDA/ROCm builds
              default to the whole card). On current builds the KV cache is sized from memory
              measured after warmup, with a fixed safety margin kept free beside the model, so on a
              tight card a lower share can still leave no room for KV blocks at all — a failed
              load&apos;s guidance names the remedy.
            </FieldDescription>
            {gpuMemoryUtilization !== undefined ? (
              <div>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => setGpuMemoryUtilization(undefined)}
                >
                  Use engine default
                </Button>
              </div>
            ) : null}
          </Field>
        </>
      ) : null}

      {scope === "model" && engine !== "vllm-docker" && knownDevices.length > 1 ? (
        <p className="text-xs text-muted-foreground">
          This engine manages GPU placement itself — distribution choices apply to vLLM (Docker).
        </p>
      ) : null}

      {scope === "model" ? (
        <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
          <CollapsibleTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              className="-ml-2 self-start"
              aria-expanded={advancedOpen}
            >
              <ChevronDownIcon
                data-icon="inline-start"
                className={cn(
                  "transition-transform motion-reduce:transition-none",
                  advancedOpen && "rotate-180",
                )}
              />
              Advanced Options
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <FieldGroup>
              {fields.kvCacheMemoryBytes ? (
                <Field>
                  <FieldLabel htmlFor="local-ai-config-kv-cache-memory">
                    KV cache memory (bytes)
                  </FieldLabel>
                  <Input
                    id="local-ai-config-kv-cache-memory"
                    inputMode="numeric"
                    className="font-mono tabular-nums"
                    placeholder="Automatic"
                    value={kvCacheMemoryBytesInput}
                    disabled={busy}
                    onChange={(event) => setKvCacheMemoryBytesInput(event.target.value)}
                  />
                  <FieldDescription>
                    Exact KV cache size in bytes. Overrides GPU memory utilization above and
                    automatic sizing: a smaller value leaves VRAM spare, a value above what fits
                    fails allocation at startup. Use the byte count vLLM&apos;s own startup log
                    suggests for this GPU, and remove it if the hardware or co-running load changes.
                  </FieldDescription>
                </Field>
              ) : null}

              {fields.disableExtensibleKvCache ? disableExtensibleKvCacheField : null}
              {fields.enforceEager ? enforceEagerField : null}

              {fields.device ? (
                <Field>
                  <FieldLabel htmlFor="local-ai-config-device">Device</FieldLabel>
                  <Input
                    id="local-ai-config-device"
                    className="font-mono"
                    placeholder="Engine default"
                    value={device}
                    disabled={busy}
                    onChange={(event) => setDevice(event.target.value)}
                  />
                </Field>
              ) : null}

              {scope === "model" && fields.runMode ? (
                <Field>
                  <FieldLabel htmlFor="local-ai-config-run-mode">Run mode</FieldLabel>
                  <Select
                    value={runMode}
                    onValueChange={(value) => setRunMode(value as "binary" | "docker")}
                  >
                    <SelectTrigger id="local-ai-config-run-mode">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="binary">Host binary</SelectItem>
                      <SelectItem value="docker">Docker</SelectItem>
                    </SelectContent>
                  </Select>
                  {runMode === "docker" ? (
                    <FieldDescription>
                      Runs in a Radium-managed container; its model store starts empty (nothing is
                      migrated from the binary install).
                    </FieldDescription>
                  ) : null}
                </Field>
              ) : null}

              {scope === "model" &&
              fields.image &&
              (engine === "vllm-docker" || runMode === "docker") ? (
                <Field>
                  <FieldLabel htmlFor="local-ai-config-image">Image</FieldLabel>
                  <Input
                    id="local-ai-config-image"
                    className="font-mono"
                    placeholder="Engine default"
                    value={image}
                    disabled={busy}
                    onChange={(event) => setImage(event.target.value)}
                  />
                </Field>
              ) : null}

              {scope === "model" && fields.gpuFlags ? (
                <Field>
                  <FieldLabel htmlFor="local-ai-config-gpu-flags">
                    GPU flags (comma-separated)
                  </FieldLabel>
                  <Input
                    id="local-ai-config-gpu-flags"
                    className="font-mono"
                    placeholder="--gpus=all"
                    value={gpuFlagsInput}
                    disabled={busy}
                    onChange={(event) => setGpuFlagsInput(event.target.value)}
                  />
                </Field>
              ) : null}

              {scope === "model" && fields.extraArgs ? (
                <Field>
                  <FieldLabel htmlFor="local-ai-config-extra-args">
                    Extra launch arguments (one per line)
                  </FieldLabel>
                  <Textarea
                    id="local-ai-config-extra-args"
                    rows={2}
                    className="font-mono"
                    placeholder="--trust-remote-code"
                    value={extraArgsInput}
                    disabled={busy}
                    onChange={(event) => setExtraArgsInput(event.target.value)}
                  />
                </Field>
              ) : null}

              {scope === "model" && fields.maxNumSeqs ? (
                <Field>
                  <FieldLabel htmlFor="local-ai-config-max-seqs">
                    Concurrent requests (subagents at once)
                  </FieldLabel>
                  <div className="flex items-center gap-3">
                    <input
                      aria-label="Concurrent requests slider"
                      type="range"
                      min={1}
                      max={256}
                      step={1}
                      className="min-w-0 flex-1"
                      value={seqsValid ? Math.min(seqsNumber, 256) : 256}
                      disabled={busy}
                      onChange={(event) => setMaxNumSeqsInput(event.target.value)}
                    />
                    <Input
                      id="local-ai-config-max-seqs"
                      type="number"
                      min={1}
                      max={4096}
                      inputMode="numeric"
                      className="w-24 shrink-0 tabular-nums"
                      placeholder="Engine default"
                      value={maxNumSeqsInput}
                      disabled={busy}
                      onChange={(event) => setMaxNumSeqsInput(event.target.value)}
                    />
                  </div>
                  <FieldDescription>
                    Up to this many subagents run on the model at once; any extra wait inside the
                    engine instead of failing. Raising it can grow the KV cache the estimate above
                    assumes.
                  </FieldDescription>
                  {seqsValid || activeRequests !== undefined ? (
                    <div className="flex flex-col gap-1.5">
                      <div className="flex flex-wrap items-center gap-1" aria-hidden="true">
                        {slotPips.map((slot) => (
                          <span
                            key={slot}
                            className={cn(
                              "size-1.5 rounded-full",
                              slot < (activeRequests ?? 0)
                                ? "bg-signal-running"
                                : "bg-muted-foreground/30",
                            )}
                          />
                        ))}
                        {seqsValid && seqsNumber > 32 ? (
                          <span className="text-xs text-muted-foreground tabular-nums">
                            +{seqsNumber - 32} more slots
                          </span>
                        ) : null}
                      </div>
                      {loadCue ? (
                        <span
                          className={cn(
                            "text-xs tabular-nums",
                            loadCue.tone === "critical" && "text-destructive",
                            loadCue.tone === "elevated" && "text-signal-awaiting",
                            loadCue.tone === "normal" && "text-muted-foreground",
                          )}
                        >
                          {loadCue.text}
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                </Field>
              ) : null}

              {scope === "model" && fields.idleTimeout ? idleTimeoutField : null}

              {scope === "model" && fields.keepAlive ? (
                <Field>
                  <FieldLabel htmlFor="local-ai-config-keep-alive">Keep alive</FieldLabel>
                  <Input
                    id="local-ai-config-keep-alive"
                    className="font-mono"
                    placeholder="Engine default"
                    value={keepAlive}
                    disabled={busy}
                    onChange={(event) => setKeepAlive(event.target.value)}
                  />
                </Field>
              ) : null}

              {scope === "model" ? (
                <FieldSet>
                  <FieldLegend>Residency</FieldLegend>
                  <Field>
                    <FieldLabel htmlFor="local-ai-config-residency">Mode</FieldLabel>
                    <Select
                      value={residencyMode}
                      onValueChange={(value) => setResidencyMode(value as ResidencyMode)}
                    >
                      <SelectTrigger id="local-ai-config-residency">
                        <SelectValue placeholder="Engine default" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="manual">Manual (pinned)</SelectItem>
                        <SelectItem value="on_demand">On-demand</SelectItem>
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="local-ai-config-idle-ttl">Idle TTL (seconds)</FieldLabel>
                    <Input
                      id="local-ai-config-idle-ttl"
                      type="number"
                      min={0}
                      max={604_800}
                      inputMode="numeric"
                      className="tabular-nums"
                      value={idleTtlInput}
                      disabled={busy || residencyMode !== "on_demand"}
                      onChange={(event) => setIdleTtlInput(event.target.value)}
                    />
                  </Field>
                </FieldSet>
              ) : null}
            </FieldGroup>
          </CollapsibleContent>
        </Collapsible>
      ) : null}

      {scope === "engine" ? (
        <>
          {fields.runMode ? (
            <>
              <Field>
                <FieldLabel htmlFor="local-ai-defaults-run-mode">Run mode</FieldLabel>
                <Select
                  value={runMode}
                  onValueChange={(value) => setRunMode(value as "binary" | "docker")}
                >
                  <SelectTrigger id="local-ai-defaults-run-mode">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="binary">Host binary</SelectItem>
                    <SelectItem value="docker">Docker</SelectItem>
                  </SelectContent>
                </Select>
                <FieldDescription>
                  {runMode === "docker"
                    ? "Runs in a Radium-managed container; its model store starts empty (nothing is migrated from the binary install)."
                    : "Runs as the host binary/service, as today."}
                </FieldDescription>
              </Field>
              {runMode === "docker" ? (
                <Field>
                  <FieldLabel htmlFor="local-ai-defaults-image">Image</FieldLabel>
                  <Input
                    id="local-ai-defaults-image"
                    className="font-mono"
                    placeholder="Engine default"
                    value={image}
                    disabled={busy}
                    onChange={(event) => setImage(event.target.value)}
                  />
                </Field>
              ) : null}
            </>
          ) : null}
          {fields.trustRemoteCode ? trustRemoteCodeField : null}
          {fields.reasoningParser ? reasoningParserField : null}
          {fields.toolCallParser ? toolCallParserField : null}
          {fields.disableExtensibleKvCache ? disableExtensibleKvCacheField : null}
          {fields.enforceEager ? enforceEagerField : null}
          <Field>
            <FieldLabel htmlFor="local-ai-defaults-store-root">Store root</FieldLabel>
            <Input
              id="local-ai-defaults-store-root"
              className="font-mono"
              placeholder="Engine default"
              value={storeRoot}
              disabled={busy}
              onChange={(event) => setStoreRoot(event.target.value)}
            />
            <FieldDescription>Governs future pulls on {workerName}.</FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor="local-ai-defaults-bind-host">Bind host</FieldLabel>
            <Input
              id="local-ai-defaults-bind-host"
              className="font-mono"
              placeholder="127.0.0.1"
              value={bindHost}
              disabled={busy}
              onChange={(event) => setBindHost(event.target.value)}
            />
          </Field>
          {nonLoopback ? (
            <Field orientation="horizontal">
              <Checkbox
                id="local-ai-defaults-non-loopback"
                checked={nonLoopbackOptIn}
                onCheckedChange={(value) => setNonLoopbackOptIn(value === true)}
              />
              <FieldLabel htmlFor="local-ai-defaults-non-loopback" className="font-normal">
                Bind beyond loopback (owner opt-in; local engine APIs are usually unauthenticated)
              </FieldLabel>
            </Field>
          ) : null}
          <Field>
            <FieldLabel htmlFor="local-ai-defaults-bind-port">Bind port</FieldLabel>
            <Input
              id="local-ai-defaults-bind-port"
              type="number"
              min={1}
              max={65_535}
              inputMode="numeric"
              className="tabular-nums"
              value={bindPortInput}
              disabled={busy}
              onChange={(event) => setBindPortInput(event.target.value)}
            />
          </Field>
          {fields.idleTimeout ? idleTimeoutField : null}
          <Field>
            <FieldLabel htmlFor="local-ai-defaults-max-models">Max resident models</FieldLabel>
            <Input
              id="local-ai-defaults-max-models"
              type="number"
              min={1}
              max={1024}
              inputMode="numeric"
              className="tabular-nums"
              value={maxModelsInput}
              disabled={busy}
              onChange={(event) => setMaxModelsInput(event.target.value)}
            />
            <FieldDescription>
              Per-engine resident budget; idle non-pinned models are evicted first.
            </FieldDescription>
          </Field>
        </>
      ) : null}

      <AlertDialog open={trustConfirmOpen} onOpenChange={(open) => setTrustConfirmOpen(open)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Run this model&apos;s custom code?</AlertDialogTitle>
            <AlertDialogDescription>
              vLLM will execute Python code shipped in the model repository, inside its container on{" "}
              {workerName}. That code runs with the container&apos;s access to this machine, so only
              enable this for repositories you trust.
              {scope === "engine"
                ? " As an engine default it applies to every vLLM (Docker) model without its own saved settings."
                : " It applies to this model's saved settings and every later load of it."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction asChild>
              <Button type="button" variant="destructive" onClick={() => setTrustRemoteCode(true)}>
                Trust remote code
              </Button>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {saveError ? (
        <p role="alert" className="text-sm text-destructive">
          {saveError}
        </p>
      ) : null}
      {hideSubmit ? null : (
        <div className="flex justify-end gap-2">
          <Button disabled={busy || (beyondTrained && !experimental)} onClick={() => void save()}>
            {submitLabel ?? "Save configuration"}
          </Button>
        </div>
      )}
    </FieldGroup>
  );
}

/** Checkbox label for one reported GPU: its marketing name when known, else its index. */
function gpuDeviceLabel(device: GpuDeviceFigure): string {
  if (device.name) return `${device.name} (GPU ${device.index})`;
  return device.vendor ? `${device.vendor} GPU ${device.index}` : `GPU ${device.index}`;
}

function trainingHint(trainedMaxContext: number | undefined): string {
  return trainedMaxContext !== undefined
    ? `, trained max ${formatContextLength(trainedMaxContext)}`
    : "";
}
