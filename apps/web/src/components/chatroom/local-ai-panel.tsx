import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ClockIcon,
  CpuIcon,
  GlobeIcon,
  MoreHorizontalIcon,
  PlusIcon,
  RefreshCwIcon,
  ServerIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
  TriangleAlertIcon,
  UsersIcon,
} from "lucide-react";

import type { ImportModel } from "contracts/gateway/models";
import type {
  LocalAiCommandKind,
  LocalAiCommandPayload,
  LocalAiEndpoint,
  LocalAiEngineReport,
  LocalAiModelReport,
  LocalAiOperationReport,
  LocalAiPreset,
} from "contracts/local-ai/contract";
import { cn } from "@/lib/utils";
import type {
  CustomImageDeclaration,
  LocalAiEngine,
  LocalAiTuningProfile,
} from "contracts/local-ai/profiles";
import { isWorkerOnline, WORKER_HEARTBEAT_INTERVAL_MS } from "contracts/worker/presence";
import { showCardNotification } from "@/components/notifications/notification-toast";
import { AgentStatus } from "@/components/agentic/agent-status";
import { EncryptionNotice } from "@/components/auth/encryption-notice";
import { formatRelativeTime } from "@/components/home/recency";
import { GroupList, Row, RowBlock, Tag } from "@/components/harness/group-list";
import { WorkspacePageHeader } from "@/components/settings/workspace-page-header";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Progress } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { useGatewayRefresh } from "@/components/gateway/use-gateway-refresh";
import { useWorkerPresenceClock } from "@/components/workspaces/worker-presence";
import { useWorkspace } from "@/components/workspaces/workspace-provider";
import { KeysLockedError } from "@/lib/crypto/key-manager";
import { useKeyStatus } from "@/lib/crypto/use-key-status";
import type { RouterOutputs } from "@/lib/trpc";
import { useTRPC } from "@/lib/use-trpc";
import { signLocalAiCommand } from "./local-ai-crypto";
import {
  authorForUpstream,
  backendChipsForGroup,
  backendListEntries,
  capabilityLabel,
  concurrencyCue,
  describeLocalAiError,
  deviceVramInUse,
  effectiveContextFor,
  endpointIsLoopback,
  engineDisplayName,
  engineLoadCandidates,
  modelFootprint,
  formatBytes,
  formatContextLength,
  groupModelInstances,
  hipfireIdleCue,
  hipfireBreakdown,
  installHintFor,
  isRegisterable,
  LOCAL_AI_CATALOGUE_PROVIDER,
  LOCAL_AI_PROVIDER_NAME,
  LOCAL_AI_PROVIDER_SLUG,
  modelStatus,
  operationCoveredByModelRow,
  operationStatus,
  primaryInstanceForGroup,
  registrationSlugFor,
  showInstallFor,
  showUninstallFor,
  extensibleKvCacheHint,
  invalidParserHint,
  kvCacheSpaceHint,
  trustRemoteCodeHint,
  vramPressure,
  type BackendChip,
  type LocalAiHardwareFigures,
} from "./local-ai-preflight";
import { LocalAiBackendDialog } from "./local-ai-backend-dialog";
import { LocalAiBackendsDialog, type LocalAiBackendEntry } from "./local-ai-backends-dialog";
import { LocalAiInstallDialog } from "./local-ai-install-dialog";
import { LocalAiLoadDialog } from "./local-ai-load-dialog";
import { LocalAiMeter } from "./local-ai-meter";
import { LocalAiOutputDialog } from "./local-ai-output-dialog";
import { LocalAiPullDialog, type QueueLocalAiCommand } from "./local-ai-pull-dialog";
import { LocalAiRegisterDialog } from "./local-ai-register-dialog";

type WorkerSummary = RouterOutputs["workers"]["list"][number];
type LocalAiStateRow = RouterOutputs["workers"]["localAi"]["state"][number];
type LocalAiProfileRow = RouterOutputs["workers"]["localAi"]["profiles"][number];

type InstallTarget = {
  workerId: string;
  workerName: string;
  engine: LocalAiEngine;
  modelId?: string;
  /** Declaration label for a per-declaration install title. */
  label?: string;
  engineReport?: LocalAiEngineReport;
};

/** Declaration target for an install pop-up opened from a model/operation error note. */
type BackendInstallTarget = { modelId: string; label: string };

type ModelDialogTarget = {
  mode: "load" | "configure" | "unload";
  workerId: string;
  workerName: string;
  model: LocalAiModelReport;
  engineReport?: LocalAiEngineReport;
  /** Every folded instance of these weights; present for a group load (engine selector). */
  group?: readonly LocalAiModelReport[];
  engines?: readonly LocalAiEngineReport[];
  allModels?: readonly LocalAiModelReport[];
};

type UninstallTarget = {
  workerId: string;
  workerName: string;
  engine: LocalAiEngine;
  engineReport: LocalAiEngineReport;
  /** Declaration (preset) id to uninstall; absent for an engine-wide uninstall. */
  modelId?: string;
  /** Declaration label for the confirmation title (per-declaration uninstalls). */
  label?: string;
  /** The declaration is a built-in preset: its uninstall also deletes cached weights. */
  isPreset?: boolean;
  /** Runtime image the uninstall removes, when the row names one. */
  image?: string;
};

type BackendDialogTarget = {
  workerId: string;
  workerName: string;
  engineReport: LocalAiEngineReport;
  /** Declaration this configure pop-up edits (custom-image rows only). */
  declaration?: CustomImageDeclaration;
  modelId?: string;
  label?: string;
};

/**
 * The Gateway import entry one local registration offers: catalogue identity from the owner's
 * registered ID (flavor or custom), the offer priced explicit zero at the effective served
 * context, and the engine-reported upstream id sent upstream unchanged.
 */
function registrationEntryFor(
  model: LocalAiModelReport,
  endpoint: LocalAiEndpoint,
  registeredId: string,
  savedProfile: LocalAiTuningProfile | undefined,
): ImportModel {
  const catalogueSlug = registrationSlugFor(registeredId);
  // A saved vLLM reasoning parser means this model thinks out loud in a separate field;
  // advertise it so the picker offers thinking levels (global rows are set once, on
  // first registration of the slug).
  const reasoning =
    savedProfile?.engine === "vllm-docker" && savedProfile.reasoningParser !== undefined;
  // A saved vLLM tool-call parser means the engine returns structured calls; advertise
  // tool support on the offer (the offer snapshot updates on re-register, unlike globals).
  const toolCalling =
    savedProfile?.engine === "vllm-docker" && savedProfile.toolCallParser !== undefined;
  return {
    global: {
      name: registeredId,
      slug: catalogueSlug,
      launch_date: Date.now(),
      type: "chat",
      description: "",
      reasoning,
      features: {},
      architecture: {
        input_modalities: ["text"],
        output_modalities: ["text"],
        tokenizer: "other",
      },
      author: authorForUpstream(registeredId),
    },
    provider: {
      model: catalogueSlug,
      upstream_model_id: endpoint.upstreamModelId ?? model.modelId,
      // The one Radium Local AI provider serves each offer from its own engine endpoint.
      endpoint: endpoint.url,
      context: effectiveContextFor(model, endpoint),
      // Unknown output limit, mirroring models.dev imports (`0`).
      max_output: 0,
      pricing: {
        input: "0",
        output: "0",
        cache_read: "0",
        cache_write: "0",
        cache_write_1h: "0",
      },
      supported_parameters: toolCalling ? ["tools", "tool_choice", "parallel_tool_calls"] : [],
      moderated: false,
    },
  };
}

/** The saved profile for one (worker, engine, model), falling back to the engine-level profile. */
function profileFor(
  profiles: readonly LocalAiProfileRow[],
  workerId: string,
  engine: LocalAiEngine,
  modelId?: string,
): LocalAiProfileRow["profile"] | undefined {
  return (
    profiles.find(
      (row) =>
        row.workerId === workerId && row.engine === engine && row.modelId === (modelId ?? null),
    )?.profile ??
    (modelId !== undefined
      ? profiles.find(
          (row) => row.workerId === workerId && row.engine === engine && row.modelId === null,
        )?.profile
      : undefined)
  );
}

/** The saved run mode for an install target (Ollama/Hipfire profiles only), as a dialog prop spread. */
function runModeForInstall(
  profiles: readonly LocalAiProfileRow[],
  target: InstallTarget,
): { runMode: "binary" | "docker" } | Record<string, never> {
  const saved = profileFor(profiles, target.workerId, target.engine, target.modelId);
  if ((saved?.engine === "ollama" || saved?.engine === "hipfire") && saved.runMode !== undefined) {
    return { runMode: saved.runMode };
  }
  return {};
}

type RemoveTarget = {
  workerId: string;
  workerName: string;
  model: LocalAiModelReport;
};

type RegisterTarget = {
  workerId: string;
  workerName: string;
  model: LocalAiModelReport;
  engineReport?: LocalAiEngineReport;
};

/** The unsigned engine hint a queue call carries beside the sealed payload, when it has one. */
function commandEngineHint(command: LocalAiCommandPayload): LocalAiEngine | undefined {
  switch (command.kind) {
    case "retune":
      return command.profile.engine;
    case "set-sudo-credential":
    case "clear-sudo-credential":
    case "refresh":
    case "resolve":
    case "preflight":
      return undefined;
    default:
      return command.engine;
  }
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

/** "Last reported 5m ago" for a report row; absolute while the presence clock has not started. */
function reportedLabel(observedAt: number | null, now: number, stale: boolean): string {
  if (observedAt === null) return "No local AI report yet";
  let when: string;
  if (now <= 0) {
    when = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(
      new Date(observedAt),
    );
  } else {
    const relative = formatRelativeTime(observedAt, now);
    when = relative === "now" ? "just now" : `${relative} ago`;
  }
  return stale ? `Last reported ${when}` : `Reported ${when}`;
}

function sentenceCase(value: string): string {
  return value.length > 0 ? `${value[0]?.toUpperCase() ?? ""}${value.slice(1)}` : value;
}

/**
 * Settings → Local AI: per-Worker models first, backends behind the header Backends button,
 * from the Worker's bounded reports. Each model row names the backends that can serve it — present there,
 * available to pull to, missing, or not servable; loading opens a fit-checked load dialog whose
 * engine selector (state and VRAM fit per backend) chooses the serving backend when several can
 * serve the entry, its Review repeats the VRAM meter and estimate breakdown, and a
 * model's Default loads… and Register actions live in its overflow menu, and each backend's
 * Install…/Default loads… open pop-ups. Terminal operation outcomes arrive as notifications;
 * this surface shows lifecycle in place.
 * Commands are signed install/load/unload/
 * remove; chat-capable OpenAI-compatible endpoints register under the Radium Local AI Gateway
 * provider from the Register pop-up. Nothing registers automatically; drift shown here is a
 * saved profile's context differing from the context the Worker currently reports running.
 */
export function LocalAiPanel() {
  const { workspaceId, workspace } = useWorkspace();
  const canManage = workspace?.role === "owner" && Boolean(workspaceId);
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const gatewayRefresh = useGatewayRefresh();
  const ownerInput = { workspace: workspaceId ?? "" };

  const stateQuery = useQuery(
    trpc.workers.localAi.state.queryOptions(ownerInput, {
      enabled: canManage,
      refetchInterval: 15_000,
    }),
  );
  const profilesQuery = useQuery(
    trpc.workers.localAi.profiles.queryOptions(ownerInput, { enabled: canManage }),
  );
  // Polls on the heartbeat cadence: the server announces a Worker's return from offline, and
  // this refetch heals within one beat if that announcement was lost.
  const workersQuery = useQuery(
    trpc.workers.list.queryOptions(ownerInput, {
      enabled: canManage,
      refetchInterval: WORKER_HEARTBEAT_INTERVAL_MS,
    }),
  );
  const credentialsQuery = useQuery(
    trpc.gateway.credentials.list.queryOptions(ownerInput, { enabled: canManage }),
  );
  const providersQuery = useQuery(
    trpc.gateway.providers.list.queryOptions(ownerInput, { enabled: canManage }),
  );

  const queueMutation = useMutation(
    trpc.workers.localAi.queue.mutationOptions({
      onSuccess: () => queryClient.invalidateQueries(trpc.workers.localAi.pathFilter()),
    }),
  );
  const saveProfileMutation = useMutation(
    trpc.workers.localAi.saveProfile.mutationOptions({
      onSuccess: () => queryClient.invalidateQueries(trpc.workers.localAi.pathFilter()),
    }),
  );
  const importProvider = useMutation(trpc.gateway.providers.import.mutationOptions(gatewayRefresh));
  const addProviderModels = useMutation(
    trpc.gateway.providers.addModels.mutationOptions(gatewayRefresh),
  );
  const setProviderEnabled = useMutation(
    trpc.gateway.providers.setEnabled.mutationOptions(gatewayRefresh),
  );
  const createCredential = useMutation(
    trpc.gateway.credentials.create.mutationOptions(gatewayRefresh),
  );

  const now = useWorkerPresenceClock();
  const [pullOpen, setPullOpen] = useState(false);
  const [installTarget, setInstallTarget] = useState<InstallTarget | null>(null);
  const [removeTarget, setRemoveTarget] = useState<RemoveTarget | null>(null);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [registeringKey, setRegisteringKey] = useState<string | null>(null);
  const [registerTarget, setRegisterTarget] = useState<RegisterTarget | null>(null);
  const [modelDialogTarget, setModelDialogTarget] = useState<ModelDialogTarget | null>(null);
  const [backendDialogTarget, setBackendDialogTarget] = useState<BackendDialogTarget | null>(null);
  const [backendsOpen, setBackendsOpen] = useState(false);
  const [uninstallTarget, setUninstallTarget] = useState<UninstallTarget | null>(null);

  const workers = workersQuery.data ?? [];
  const onlineWorkers = workers.filter(
    (worker) => worker.status === "active" && now > 0 && isWorkerOnline(worker.lastSeenAt, now),
  );
  // Every enrolled (non-revoked) Worker: a refresh queued while one is offline is claimed
  // on reconnect, so Refresh targets enrollment, not the presence clock.
  const enrolledWorkers = workers.filter((worker) => worker.status === "active");
  const stateRows = stateQuery.data ?? [];
  const profiles = profilesQuery.data ?? [];

  // How many Workers hold each content digest, so a shared model says so on every row.
  const digestCounts = new Map<string, number>();
  for (const row of stateRows) {
    const digests = new Set<string>();
    for (const model of row.report?.models ?? []) {
      if (model.digest) digests.add(model.digest);
    }
    for (const digest of digests) digestCounts.set(digest, (digestCounts.get(digest) ?? 0) + 1);
  }

  /**
   * Seals, signs, and queues one command. Signing failures (locked keys, unpaired Worker) show
   * as a notifications card here so every caller shares them; successes stay silent — the panel
   * shows the work in place and its outcome arrives as a notification.
   */
  const queueCommand: QueueLocalAiCommand = async (workerId, command, options) => {
    if (!workspaceId || pendingAction) return false;
    setPendingAction(`queue:${command.kind}:${workerId}`);
    try {
      const signed = await signLocalAiCommand({
        workspaceId,
        workerId,
        command,
        ...(options?.clientId ? { clientId: options.clientId } : {}),
      });
      const engine = options?.engine ?? commandEngineHint(command);
      await queueMutation.mutateAsync({
        workspace: workspaceId,
        workerId,
        kind: command.kind,
        ...(engine ? { engine } : {}),
        signed,
      });
      return true;
    } catch (error) {
      showCardNotification({
        title: "Could not queue the command",
        body:
          error instanceof KeysLockedError
            ? "Unlock your keys to queue commands on this Worker."
            : errorMessage(error, "Could not queue the command."),
        tone: "error",
      });
      return false;
    } finally {
      setPendingAction(null);
    }
  };

  /**
   * Queue a signed refresh for every enrolled Worker: online ones re-scan their
   * engines/models/hardware and report back at once (instead of the panel waiting out the
   * periodic report cadence), and offline ones claim theirs on reconnect — queued commands
   * survive a Worker being offline, so Refresh must not die with presence.
   */
  async function refreshWorkers() {
    const onlineIds = new Set(onlineWorkers.map((worker) => worker.workerId));
    let queuedForOffline = false;
    for (const worker of enrolledWorkers) {
      const queued = await queueCommand(worker.workerId, { kind: "refresh" });
      if (queued && !onlineIds.has(worker.workerId)) queuedForOffline = true;
    }
    if (queuedForOffline) {
      showCardNotification({
        title: "Refresh queued",
        body: "Offline Workers will re-scan and report as soon as they reconnect.",
        tone: "success",
      });
    }
  }

  /**
   * Save a desired profile (model-scoped or engine defaults) and queue its signed retune,
   * exactly as the removed tune dialog did. Resolves an inline error message or `null`.
   */
  const saveConfig = async (
    workerId: string,
    engine: LocalAiEngine,
    modelId: string | undefined,
    profile: LocalAiTuningProfile,
  ): Promise<string | null> => {
    if (!workspaceId) return "Open a workspace to save configuration.";
    try {
      await saveProfileMutation.mutateAsync({
        workspace: workspaceId,
        workerId,
        engine,
        ...(modelId ? { modelId } : {}),
        profile,
      });
    } catch (error) {
      return errorMessage(error, "Could not save the configuration.");
    }
    const queued = await queueCommand(
      workerId,
      { kind: "retune", profile, ...(modelId ? { modelId } : {}) },
      { engine },
    );
    return queued ? null : "Saved, but queuing the retune command failed (see above).";
  };

  /**
   * Persist the install pop-up's run-mode choice as the engine defaults (merged onto the
   * saved profile), so the install that follows — and every later load/uninstall — runs the
   * mode the owner just picked.
   */
  const saveRunModeForInstall = async (mode: "binary" | "docker"): Promise<string | null> => {
    if (!installTarget) return "No install target.";
    const saved = profileFor(
      profiles,
      installTarget.workerId,
      installTarget.engine,
      installTarget.modelId,
    );
    let profile: LocalAiTuningProfile;
    if (saved?.engine === "ollama" || saved?.engine === "hipfire") {
      profile = { ...saved, runMode: mode };
    } else if (installTarget.engine === "ollama") {
      profile = { engine: "ollama", runMode: mode };
    } else if (installTarget.engine === "hipfire") {
      profile = { engine: "hipfire", runMode: mode };
    } else {
      return "Run mode applies to Ollama and Hipfire only.";
    }
    return saveConfig(installTarget.workerId, installTarget.engine, installTarget.modelId, profile);
  };

  /**
   * Queue the load/start (or unload/stop) for one model instance; resolves acceptance. The
   * load dialog calls this after its save succeeds, the row's Unload button calls it directly.
   */
  async function queueModelToggle(
    workerId: string,
    model: LocalAiModelReport,
    engineReport?: LocalAiEngineReport,
  ): Promise<boolean> {
    if (pendingAction) return false;
    const loaded = model.state === "loaded";
    const stopMapped = engineReport?.unloadSupport === "stop-mapped";
    let kind: LocalAiCommandKind;
    if (loaded) kind = stopMapped ? "stop" : "unload";
    else kind = stopMapped ? "start" : "load";
    // No queued toast: the model row shows the transition in place, and the terminal outcome
    // arrives as a notification when the Worker receipts it.
    return queueCommand(
      workerId,
      { kind, engine: model.engine, modelId: model.modelId },
      { engine: model.engine },
    );
  }

  async function toggleModelState(
    workerId: string,
    model: LocalAiModelReport,
    engineReport?: LocalAiEngineReport,
  ) {
    await queueModelToggle(workerId, model, engineReport);
  }

  /**
   * Queue the signed uninstall for one backend or declaration; only its own install is removed
   * (a preset's uninstall, handled Worker-side, also deletes its cached weights).
   */
  async function uninstallBackend() {
    if (!uninstallTarget || pendingAction) return;
    const { workerId, engine, modelId } = uninstallTarget;
    const queued = await queueCommand(
      workerId,
      { kind: "uninstall", engine, ...(modelId !== undefined ? { modelId } : {}) },
      { engine },
    );
    if (queued) {
      setUninstallTarget(null);
    }
  }

  async function removeModel() {
    if (!removeTarget || pendingAction) return;
    const { workerId, model } = removeTarget;
    const queued = await queueCommand(
      workerId,
      { kind: "remove", engine: model.engine, modelId: model.modelId },
      { engine: model.engine },
    );
    if (queued) {
      setRemoveTarget(null);
    }
  }

  /**
   * Confirmed registration from the Register pop-up, through the ordinary Gateway provider
   * path: an offer at the reported endpoint on the workspace's one Radium Local AI provider,
   * plus the dummy credential local unauthenticated engines require (created once, with the
   * provider), at the effective served context with explicit zero pricing. The provider
   * merges (`addModels`) when it exists — provider `import` replaces the whole snapshot,
   * which used to delete earlier offers when a second model registered — and imports only
   * when creating it. The catalogue slug and display name derive from the owner's registered
   * ID (a `:flavor` or custom ID); the upstream id sent to the engine is unchanged, and each
   * offer records its own engine endpoint for the custom local-AI provider to dispatch to.
   */
  async function registerModel(registeredId: string) {
    const target = registerTarget;
    if (!workspaceId || !target || registeringKey || pendingAction) return;
    const { workerId, model, engineReport } = target;
    const endpoint = model.endpoint ?? engineReport?.endpoint;
    if (!endpoint || endpoint.kind !== "openai-compatible" || !endpoint.url) return;
    const key = `${workerId}:${model.engine}:${model.modelId}`;
    const slug = LOCAL_AI_PROVIDER_SLUG;
    const displayName = registeredId;
    // Decide merge-vs-create from a fresh provider list: a stale or still-loading cache
    // must never make a merge look like a create (import replaces the whole snapshot).
    const providersResult = await providersQuery.refetch();
    if (providersResult.data === undefined) {
      showCardNotification({
        title: "Could not register this model",
        body: "Could not load the workspace providers to check for an existing Radium Local AI provider. Try again.",
        tone: "error",
      });
      return;
    }
    const existing = providersResult.data.find((provider) => provider.slug === slug);
    setRegisteringKey(key);
    try {
      const entry = registrationEntryFor(
        model,
        endpoint,
        registeredId,
        profileFor(profiles, workerId, model.engine, model.modelId),
      );
      if (existing) {
        await addProviderModels.mutateAsync({
          workspace: workspaceId,
          slug,
          models: [entry],
        });
        if (!existing.enabled) {
          await setProviderEnabled.mutateAsync({ workspace: workspaceId, slug, enabled: true });
        }
      } else {
        await importProvider.mutateAsync({
          workspace: workspaceId,
          provider: {
            slug,
            name: LOCAL_AI_PROVIDER_NAME,
            catalogue_provider: LOCAL_AI_CATALOGUE_PROVIDER,
            npm: "radium-local-ai",
            env: ["API_KEY"],
            enabled: true,
          },
          models: [entry],
        });
      }
      const hasCredential = (credentialsQuery.data ?? []).some(
        (credential) => credential.provider === slug && credential.enabled,
      );
      if (!hasCredential) {
        try {
          await createCredential.mutateAsync({
            workspace: workspaceId,
            provider: slug,
            values: { API_KEY: "local" },
          });
        } catch (credentialError) {
          showCardNotification({
            title: "Registered, credential missing",
            body: `Registered ${displayName}, but its dummy credential could not be created: ${errorMessage(credentialError, "unknown error")}`,
            tone: "error",
          });
          setRegisterTarget(null);
          return;
        }
      }
      showCardNotification({
        title: "Registered",
        body: `${displayName} is now offered by Radium Local AI.`,
        tone: "success",
      });
      setRegisterTarget(null);
    } catch (error) {
      showCardNotification({
        title: "Could not register this model",
        body: errorMessage(error, "Could not register this model."),
        tone: "error",
      });
    } finally {
      setRegisteringKey(null);
    }
  }

  const backendsByWorker = stateRows.map((row) => {
    const workerEntry = workers.find((entry) => entry.workerId === row.workerId);
    const offline =
      now > 0 && workerEntry !== undefined && !isWorkerOnline(workerEntry.lastSeenAt, now);
    return {
      workerId: row.workerId,
      workerName: workerEntry?.name ?? row.workerId.slice(0, 8),
      stale: row.stale,
      backends: backendListEntries(row.report).map((entry) => {
        // The resident-budget meter is engine-scoped; per-declaration rows do not repeat it.
        const defaultsProfile =
          entry.modelId === undefined
            ? profileFor(profiles, row.workerId, entry.engineReport.engine)
            : undefined;
        // Hipfire's Uninstall… follows the saved run mode, which a report alone lacks; every
        // other row keeps the report-computed gate (not-yet-pulled presets stay uninstall-less).
        const runMode = defaultsProfile?.engine === "hipfire" ? defaultsProfile.runMode : undefined;
        return {
          ...entry,
          canUninstall:
            entry.engineReport.engine === "hipfire"
              ? showUninstallFor(entry.engineReport, entry.modelId, runMode)
              : entry.canUninstall,
          actionsDisabled: !canManage || row.stale || offline || pendingAction !== null,
          defaultsProfile,
        };
      }),
    };
  });

  const uninstallName =
    uninstallTarget?.label ??
    (uninstallTarget ? engineDisplayName(uninstallTarget.engine) : "this backend");
  let refreshTitle: string | undefined;
  if (enrolledWorkers.length === 0) {
    refreshTitle = "No enrolled Worker";
  } else if (enrolledWorkers.length > onlineWorkers.length) {
    refreshTitle = "Queues a refresh for every Worker; offline Workers run it on reconnect";
  }
  let uninstallDescription =
    "This removes only the backend's own install on that machine — its runtime image or user-space binary. Model weights stay on the machine, and the backend can be installed again any time.";
  if (uninstallTarget?.modelId !== undefined) {
    uninstallDescription = uninstallTarget.isPreset
      ? `This stops and removes its container, removes the ${uninstallTarget.image ?? "preset"} image, and deletes the weights it downloaded into this Worker's cache on that machine. The preset itself stays available to pull again any time.`
      : `This stops and removes its container and removes the ${uninstallTarget.image ?? "declaration"} image on that machine. Downloaded weights in the shared cache stay, and the declaration can be installed again any time.`;
  }

  return (
    <>
      <WorkspacePageHeader
        title="Local AI"
        description="Manage models on your Workers. Register a model to use it through Gateway."
        action={
          <span className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={!canManage || enrolledWorkers.length === 0 || pendingAction !== null}
              title={refreshTitle}
              onClick={() => void refreshWorkers()}
            >
              <RefreshCwIcon data-icon="inline-start" />
              Refresh
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!canManage || stateRows.length === 0}
              title={stateRows.length === 0 ? "No Workers report backends yet" : undefined}
              onClick={() => setBackendsOpen(true)}
            >
              <CpuIcon data-icon="inline-start" />
              Backends
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!canManage || onlineWorkers.length === 0}
              title={onlineWorkers.length === 0 ? "No online Worker" : undefined}
              onClick={() => setPullOpen(true)}
            >
              <PlusIcon data-icon="inline-start" />
              Pull model
            </Button>
          </span>
        }
      />
      {canManage ? <UnlockNotice /> : null}

      {stateQuery.error ? (
        <GroupList title="Workers">
          <RowBlock className="text-sm text-destructive">
            Could not load local AI state. Try refreshing the page.
          </RowBlock>
        </GroupList>
      ) : stateQuery.data === undefined ? (
        <GroupList title="Workers">
          <RowBlock>
            <Skeleton className="h-8" />
            <Skeleton className="h-8" />
          </RowBlock>
        </GroupList>
      ) : stateRows.length === 0 ? (
        <Empty className="border border-dashed">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <ServerIcon />
            </EmptyMedia>
            <EmptyTitle>No Workers</EmptyTitle>
            <EmptyDescription>
              Enroll a Worker in Workers to manage local AI engines on its machine.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        stateRows.map((row, index) => (
          <WorkerGroup
            key={row.workerId}
            hipfire={backendsByWorker[index]?.backends.find(
              (entry) => entry.engineReport.engine === "hipfire",
            )}
            onRecoverHipfire={(dockerAction) => {
              if (canManage)
                void queueCommand(row.workerId, { kind: "start", engine: "hipfire", dockerAction });
            }}
            stateRow={row}
            worker={workers.find((entry) => entry.workerId === row.workerId)}
            now={now}
            profiles={profiles}
            digestCounts={digestCounts}
            pendingAction={pendingAction}
            registeringKey={registeringKey}
            onToggleModel={(model, engineReport) =>
              void toggleModelState(row.workerId, model, engineReport)
            }
            onRegister={(model, engineReport) =>
              setRegisterTarget({
                workerId: row.workerId,
                workerName:
                  workers.find((entry) => entry.workerId === row.workerId)?.name ??
                  row.workerId.slice(0, 8),
                model,
                ...(engineReport ? { engineReport } : {}),
              })
            }
            onInstallBackend={(engineReport, target) =>
              setInstallTarget({
                workerId: row.workerId,
                workerName:
                  workers.find((entry) => entry.workerId === row.workerId)?.name ??
                  row.workerId.slice(0, 8),
                engine: engineReport.engine,
                engineReport,
                ...(target ? { modelId: target.modelId, label: target.label } : {}),
              })
            }
            onOpenModelDialog={(mode, model, engineReport) =>
              setModelDialogTarget({
                mode,
                workerId: row.workerId,
                workerName:
                  workers.find((entry) => entry.workerId === row.workerId)?.name ??
                  row.workerId.slice(0, 8),
                model,
                ...(engineReport ? { engineReport } : {}),
              })
            }
            onRemove={(model) =>
              setRemoveTarget({
                workerId: row.workerId,
                workerName:
                  workers.find((entry) => entry.workerId === row.workerId)?.name ??
                  row.workerId.slice(0, 8),
                model,
              })
            }
            onUninstallPreset={(model, engineReport, preset) =>
              setUninstallTarget({
                workerId: row.workerId,
                workerName:
                  workers.find((entry) => entry.workerId === row.workerId)?.name ??
                  row.workerId.slice(0, 8),
                engine: model.engine,
                engineReport,
                modelId: model.modelId,
                label: model.name ?? model.modelId,
                isPreset: true,
                image: preset.image,
              })
            }
            onOpenGroupDialog={(mode, model, group) =>
              setModelDialogTarget({
                mode,
                workerId: row.workerId,
                workerName:
                  workers.find((entry) => entry.workerId === row.workerId)?.name ??
                  row.workerId.slice(0, 8),
                model,
                group,
                engines: row.report?.engines ?? [],
                allModels: row.report?.models ?? [],
                ...(row.report?.engines.find((entry) => entry.engine === model.engine)
                  ? {
                      engineReport: row.report.engines.find(
                        (entry) => entry.engine === model.engine,
                      ),
                    }
                  : {}),
              })
            }
          />
        ))
      )}

      {pullOpen ? (
        <LocalAiPullDialog
          workspaceId={workspaceId}
          onlineWorkers={onlineWorkers}
          queueCommand={queueCommand}
          onOpenChange={setPullOpen}
        />
      ) : null}

      {installTarget ? (
        <LocalAiInstallDialog
          workerId={installTarget.workerId}
          workerName={installTarget.workerName}
          engine={installTarget.engine}
          {...runModeForInstall(profiles, installTarget)}
          onSaveRunMode={saveRunModeForInstall}
          {...(installTarget.modelId ? { modelId: installTarget.modelId } : {})}
          {...(installTarget.label ? { installLabel: installTarget.label } : {})}
          {...(installTarget.engineReport ? { engineReport: installTarget.engineReport } : {})}
          {...(stateRows.find((row) => row.workerId === installTarget.workerId)?.report
            ?.sudoCredentialStored
            ? { storedSudoPassword: true }
            : {})}
          queueCommand={queueCommand}
          onOpenChange={(open) => {
            if (!open) setInstallTarget(null);
          }}
        />
      ) : null}

      {backendsOpen ? (
        <LocalAiBackendsDialog
          workers={backendsByWorker}
          onRecover={(workerId, entry, dockerAction) => {
            if (entry.actionsDisabled) return;
            void queueCommand(workerId, {
              kind: "start",
              engine: entry.engineReport.engine,
              dockerAction,
            });
          }}
          onInstall={(workerId, workerName, entry) => {
            setBackendsOpen(false);
            setInstallTarget({
              workerId,
              workerName,
              engine: entry.engineReport.engine,
              engineReport: entry.engineReport,
              ...(entry.modelId ? { modelId: entry.modelId, label: entry.title } : {}),
            });
          }}
          onConfigure={(workerId, workerName, entry) => {
            setBackendsOpen(false);
            setBackendDialogTarget({
              workerId,
              workerName,
              engineReport: entry.engineReport,
              ...(entry.declaration ? { declaration: entry.declaration } : {}),
              ...(entry.modelId ? { modelId: entry.modelId, label: entry.title } : {}),
            });
          }}
          onUninstall={(workerId, workerName, entry) => {
            setBackendsOpen(false);
            setUninstallTarget({
              workerId,
              workerName,
              engine: entry.engineReport.engine,
              engineReport: entry.engineReport,
              ...(entry.modelId !== undefined ? { modelId: entry.modelId } : {}),
              ...(entry.modelId !== undefined ? { label: entry.title } : {}),
              ...(entry.isPreset ? { isPreset: true } : {}),
              ...(entry.image !== undefined ? { image: entry.image } : {}),
            });
          }}
          onOpenChange={setBackendsOpen}
        />
      ) : null}

      {modelDialogTarget ? (
        <LocalAiLoadDialog
          mode={modelDialogTarget.mode}
          workerName={modelDialogTarget.workerName}
          model={modelDialogTarget.model}
          {...(modelDialogTarget.engineReport
            ? { engineReport: modelDialogTarget.engineReport }
            : {})}
          {...(modelDialogTarget.group ? { group: modelDialogTarget.group } : {})}
          {...(modelDialogTarget.engines ? { engines: modelDialogTarget.engines } : {})}
          {...(modelDialogTarget.allModels ? { allModels: modelDialogTarget.allModels } : {})}
          hardware={
            stateRows.find((row) => row.workerId === modelDialogTarget.workerId)?.report?.hardware
          }
          profileFor={(engine, modelId) =>
            profileFor(profiles, modelDialogTarget.workerId, engine, modelId)
          }
          disabled={pendingAction !== null}
          onSaveConfig={(engine, modelId, profile) =>
            saveConfig(modelDialogTarget.workerId, engine, modelId, profile)
          }
          onQueueLoad={(loadModel, loadReport) =>
            queueModelToggle(modelDialogTarget.workerId, loadModel, loadReport)
          }
          onQueuePull={(pullReport, reference) =>
            queueCommand(
              modelDialogTarget.workerId,
              { kind: "pull", engine: pullReport.engine, reference },
              { engine: pullReport.engine },
            )
          }
          onOpenChange={(open) => {
            if (!open) setModelDialogTarget(null);
          }}
        />
      ) : null}

      {registerTarget ? (
        <LocalAiRegisterDialog
          model={registerTarget.model}
          {...(registerTarget.engineReport ? { engineReport: registerTarget.engineReport } : {})}
          registering={
            registeringKey ===
            `${registerTarget.workerId}:${registerTarget.model.engine}:${registerTarget.model.modelId}`
          }
          onConfirm={(registeredId) => void registerModel(registeredId)}
          onOpenChange={(open) => {
            if (!open) setRegisterTarget(null);
          }}
        />
      ) : null}

      {backendDialogTarget ? (
        <LocalAiBackendDialog
          workerName={backendDialogTarget.workerName}
          {...(backendDialogTarget.label ? { titleLabel: backendDialogTarget.label } : {})}
          engineReport={backendDialogTarget.engineReport}
          defaultsProfile={profileFor(
            profiles,
            backendDialogTarget.workerId,
            backendDialogTarget.engineReport.engine,
          )}
          defaultsDeclaration={
            backendDialogTarget.declaration ??
            stateRows
              .find((row) => row.workerId === backendDialogTarget.workerId)
              ?.report?.models.find(
                (model) =>
                  model.engine === backendDialogTarget.engineReport.engine && model.declaration,
              )?.declaration
          }
          disabled={pendingAction !== null}
          showInstall={showInstallFor(backendDialogTarget.engineReport)}
          onSaveDefaults={(profile) =>
            saveConfig(
              backendDialogTarget.workerId,
              backendDialogTarget.engineReport.engine,
              undefined,
              profile,
            )
          }
          onInstall={() => {
            setBackendDialogTarget(null);
            setInstallTarget({
              workerId: backendDialogTarget.workerId,
              workerName: backendDialogTarget.workerName,
              engine: backendDialogTarget.engineReport.engine,
              engineReport: backendDialogTarget.engineReport,
              ...(backendDialogTarget.modelId ? { modelId: backendDialogTarget.modelId } : {}),
              ...(backendDialogTarget.label ? { label: backendDialogTarget.label } : {}),
            });
          }}
          onOpenChange={(open) => {
            if (!open) setBackendDialogTarget(null);
          }}
        />
      ) : null}

      <AlertDialog
        open={uninstallTarget !== null}
        onOpenChange={(open) => {
          if (!open && !pendingAction) setUninstallTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Uninstall {uninstallName} on {uninstallTarget?.workerName}?
            </AlertDialogTitle>
            <AlertDialogDescription>{uninstallDescription}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button
              variant="outline"
              disabled={pendingAction !== null}
              onClick={() => setUninstallTarget(null)}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={pendingAction !== null}
              onClick={() => void uninstallBackend()}
            >
              {pendingAction !== null ? <Spinner data-icon="inline-start" /> : null}
              Uninstall
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={removeTarget !== null}
        onOpenChange={(open) => {
          if (!open && !pendingAction) setRemoveTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Remove {removeTarget?.model.name ?? removeTarget?.model.modelId}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              This removes the model from its engine on {removeTarget?.workerName}. Bytes other
              references still use stay on the machine until the last reference is removed.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button
              variant="outline"
              disabled={pendingAction !== null}
              onClick={() => setRemoveTarget(null)}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={pendingAction !== null}
              onClick={() => void removeModel()}
            >
              {pendingAction !== null ? <Spinner data-icon="inline-start" /> : null}
              Remove model
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** Unlock prompt while keys are locked or missing; signing needs the unlocked owner identity. */
function UnlockNotice() {
  const keyStatus = useKeyStatus();
  if (keyStatus.state !== "locked" && keyStatus.state !== "no-keys") return null;
  return (
    <div className="px-4">
      <EncryptionNotice />
    </div>
  );
}

function WorkerGroup({
  hipfire,
  onRecoverHipfire,
  stateRow,
  worker,
  now,
  profiles,
  digestCounts,
  pendingAction,
  registeringKey,
  onToggleModel,
  onRegister,
  onOpenModelDialog,
  onRemove,
  onUninstallPreset,
  onInstallBackend,
  onOpenGroupDialog,
}: {
  stateRow: LocalAiStateRow;
  hipfire?: LocalAiBackendEntry;
  onRecoverHipfire: (action: "start" | "restart") => void;
  worker?: WorkerSummary;
  now: number;
  profiles: readonly LocalAiProfileRow[];
  digestCounts: Map<string, number>;
  pendingAction: string | null;
  registeringKey: string | null;
  onToggleModel: (model: LocalAiModelReport, engineReport?: LocalAiEngineReport) => void;
  onRegister: (model: LocalAiModelReport, engineReport?: LocalAiEngineReport) => void;
  onOpenModelDialog: (
    mode: "load" | "configure",
    model: LocalAiModelReport,
    engineReport?: LocalAiEngineReport,
  ) => void;
  onRemove: (model: LocalAiModelReport) => void;
  /** Opens the uninstall confirmation for a preset-backed model (full deletion, not Remove…). */
  onUninstallPreset: (
    model: LocalAiModelReport,
    engineReport: LocalAiEngineReport,
    preset: LocalAiPreset,
  ) => void;
  /** Opens one backend's install pop-up (from its error notes), optionally for one declaration. */
  onInstallBackend: (engineReport: LocalAiEngineReport, target?: BackendInstallTarget) => void;
  /** Open the group pop-up (engine selector inside) for one folded entry, to load or unload. */
  onOpenGroupDialog: (
    mode: "load" | "unload",
    model: LocalAiModelReport,
    group: readonly LocalAiModelReport[],
  ) => void;
}) {
  const workerName = worker?.name ?? stateRow.workerId.slice(0, 8);
  const offline = now > 0 && worker !== undefined && !isWorkerOnline(worker.lastSeenAt, now);
  const actionsDisabled = stateRow.stale || offline;
  const report = stateRow.report;
  const hardware: LocalAiHardwareFigures | undefined = report?.hardware;
  const gpuCountLabel =
    hardware?.devices !== undefined && hardware.devices.length > 1
      ? `${hardware.devices.length} GPUs · `
      : "";
  const hardwareLabel =
    hardware?.vramBytes !== undefined || hardware?.totalRamBytes !== undefined
      ? `${gpuCountLabel}${[
          hardware.vramBytes !== undefined ? `${formatBytes(hardware.vramBytes)} VRAM` : undefined,
          hardware.totalRamBytes !== undefined
            ? `${formatBytes(hardware.totalRamBytes)} RAM`
            : undefined,
        ]
          .filter(Boolean)
          .join(" · ")}`
      : null;
  const description = (
    <span className="flex flex-wrap items-center gap-2">
      <span>{reportedLabel(stateRow.observedAt, now, stateRow.stale)}</span>
      {hardwareLabel ? <span className="tabular-nums">{hardwareLabel}</span> : null}
      {stateRow.stale ? <Tag>Stale</Tag> : null}
      {offline ? <Tag>Offline</Tag> : null}
    </span>
  );

  if (!report) {
    return (
      <GroupList title={workerName} description={description}>
        <RowBlock className="text-sm text-muted-foreground">
          This Worker has not reported local AI engines yet.
        </RowBlock>
      </GroupList>
    );
  }

  // Models are the primary list: flat and name-sorted (same-name instances from different
  // backends sit together, loaded first), with backends reduced to the strip above them.
  const sortedModels = [...report.models].sort((a, b) => {
    const byName = (a.name ?? a.modelId).localeCompare(b.name ?? b.modelId);
    if (byName !== 0) return byName;
    const aLoaded = a.state === "loaded" ? 0 : 1;
    const bLoaded = b.state === "loaded" ? 0 : 1;
    if (aLoaded !== bLoaded) return aLoaded - bLoaded;
    return a.engine.localeCompare(b.engine);
  });

  const recovery = hipfire?.dockerAction;
  const startingHipfire = hipfire?.status.state === "executing";
  const loadedModels = report.models.filter((model) => model.state === "loaded");
  const loadedEstimates = loadedModels.map((model) =>
    modelFootprint(
      model,
      report.engines.find((entry) => entry.engine === model.engine),
      profileFor(profiles, stateRow.workerId, model.engine, model.modelId),
    ),
  );
  const pressure = vramPressure(
    loadedEstimates.map((estimate) => estimate.maxBytes ?? estimate.minBytes),
    hardware?.vramBytes,
  );
  const incomplete = loadedEstimates.some((estimate) => !estimate.known);
  const vramTotal = hardware?.vramBytes;
  const usedVram = deviceVramInUse(hardware);

  let pressureCue: ReactNode = null;
  if (pressure && vramTotal !== undefined) {
    const overBy = pressure.estimatedBytes - vramTotal;
    const freeRam = loadedModels.some((model) => model.engine === "hipfire")
      ? undefined
      : hardware?.freeRamBytes;
    if (pressure.band === "critical" && overBy > 0) {
      pressureCue =
        freeRam !== undefined && pressure.estimatedBytes <= vramTotal + freeRam ? (
          <span className="flex items-center gap-1 text-xs text-signal-awaiting">
            <TriangleAlertIcon className="size-3.5 shrink-0" />
            Over VRAM by {formatBytes(overBy)} — the excess spills to system RAM, so subagents on
            this machine will slow down.
          </span>
        ) : (
          <span className="flex items-center gap-1 text-xs text-destructive">
            <TriangleAlertIcon className="size-3.5 shrink-0" />
            Loaded models exceed VRAM
            {freeRam !== undefined ? ` + free RAM by ${formatBytes(overBy - freeRam)}` : ""} —
            unload a model or lower a context before loading more.
          </span>
        );
    } else if (pressure.band === "elevated") {
      pressureCue = (
        <span className="flex items-center gap-1 text-xs text-signal-awaiting">
          <TriangleAlertIcon className="size-3.5 shrink-0" />
          Close to full — the next load may spill to RAM or fail.
        </span>
      );
    }
  }

  return (
    <GroupList title={workerName} description={description}>
      {startingHipfire ? (
        <RowBlock>
          <AgentStatus state="executing" label="Starting Hipfire…" />
        </RowBlock>
      ) : null}
      {recovery && hipfire ? (
        <RowBlock>
          <div role="alert" className="flex items-center gap-3 text-sm">
            <TriangleAlertIcon className="size-4 shrink-0 text-signal-awaiting" />
            <span className="flex-1">
              {recovery === "restart" ? "Hipfire isn’t responding." : "Hipfire is offline."} Its
              model list may be out of date.
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={hipfire.actionsDisabled}
              onClick={() => onRecoverHipfire(recovery)}
            >
              {recovery === "restart" ? "Restart Hipfire" : "Start Hipfire"}
            </Button>
          </div>
        </RowBlock>
      ) : null}
      {pressure && vramTotal !== undefined ? (
        <RowBlock className="flex flex-col gap-1.5">
          <LocalAiMeter
            label={incomplete ? "Partial VRAM estimate" : "Estimated VRAM at full context"}
            percent={pressure.percent}
            stale={stateRow.stale}
            valueText={`${incomplete ? "At least " : "~"}${formatBytes(pressure.estimatedBytes)} of ${formatBytes(vramTotal)}`}
          />
          {usedVram !== undefined ? (
            <span className="text-xs text-muted-foreground tabular-nums">
              {formatBytes(usedVram)} in use now across all processes
            </span>
          ) : null}
          {pressureCue}
          {pressure.unknownLoaded > 0 ? (
            <span className="text-xs text-muted-foreground">
              Plus {pressure.unknownLoaded} {pressure.unknownLoaded === 1 ? "model" : "models"}{" "}
              loaded with unknown footprint.
            </span>
          ) : null}
        </RowBlock>
      ) : null}
      {report.operations
        // Finished successes leave the surface (their outcome arrived as a notification);
        // failures ride their model row instead of a competing box. What stays: in-flight
        // work no model row shows, and failures with no model row (see
        // `operationCoveredByModelRow`).
        .filter((operation) => operation.state !== "succeeded")
        .map((operation) => {
          const opEngineReport = operation.engine
            ? report.engines.find((entry) => entry.engine === operation.engine)
            : undefined;
          const opInstall =
            opEngineReport &&
            operation.engine &&
            (operation.errorCode === "LOCAL_AI_SUDO_REQUIRED" ||
              operation.errorCode === "LOCAL_AI_ENGINE_UNAVAILABLE") &&
            showInstallFor(opEngineReport)
              ? () =>
                  onInstallBackend(
                    opEngineReport,
                    operation.engine === "custom-image" && operation.modelId
                      ? { modelId: operation.modelId, label: operation.modelId }
                      : undefined,
                  )
              : undefined;
          if (operationCoveredByModelRow(operation, report.models)) return null;
          return (
            <OperationRow
              key={operation.clientId}
              operation={operation}
              hint={
                (operation.engine
                  ? sudoHintFor(
                      operation.errorCode,
                      operation.engine,
                      opEngineReport?.reason,
                      report.sudoCredentialStored ?? false,
                    )
                  : null) ??
                trustRemoteCodeHint(operation.detail) ??
                extensibleKvCacheHint(operation.detail) ??
                invalidParserHint(operation.detail) ??
                kvCacheSpaceHint(operation.detail) ??
                undefined
              }
              onInstall={opInstall}
            />
          );
        })}
      {report.engines.length === 0 ? (
        <RowBlock>
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <CpuIcon />
              </EmptyMedia>
              <EmptyTitle>No backends detected</EmptyTitle>
              <EmptyDescription>
                No local engines answered on this Worker. Install Docker/Ollama on the machine
                itself; the backends appear here once the Worker reports them.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        </RowBlock>
      ) : null}
      {sortedModels.length > 0 ? (
        <RowBlock className="py-2">
          <span className="text-xs text-subtle-foreground">
            Models · {groupModelInstances(sortedModels).length}
          </span>
        </RowBlock>
      ) : null}
      {groupModelInstances(sortedModels).map((group) => {
        const [first] = group;
        if (first === undefined) return null;
        // One entry per weights: the loaded instance is primary when one is loaded, else a
        // known-state instance, else the first listed; folded siblings surface through chips,
        // and several serving backends put an engine selector inside the pop-up the button opens.
        const model = primaryInstanceForGroup(group) ?? first;
        const loadedCopies = group.filter((entry) => entry.state === "loaded").length;
        const engineReport = report.engines.find((entry) => entry.engine === model.engine);
        const chips = backendChipsForGroup(model, group, report.engines, report.models);
        const multipleEngines =
          engineLoadCandidates(model, group, report.engines, report.models).length > 1;
        // The newest failed operation against any instance of these weights rides this row
        // (code, engine output, install retry) — never a separate operation box beside the
        // notification that already announced the outcome.
        const failedOperation = [...report.operations]
          .reverse()
          .find(
            (operation) =>
              operation.state === "failed" &&
              operation.engine !== undefined &&
              operation.modelId !== undefined &&
              group.some(
                (entry) => entry.engine === operation.engine && entry.modelId === operation.modelId,
              ),
          );
        const declaration = model.engine === "custom-image" ? model.declaration : undefined;
        const declarationTarget: BackendInstallTarget | undefined = declaration
          ? {
              modelId: declaration.id,
              label: declaration.label ?? model.name ?? declaration.id,
            }
          : undefined;
        // A preset-backed model deletes fully (container, image, cached weights), so its row
        // action is Uninstall… — container-only Remove… would leave the image and resurrect it.
        const preset =
          model.engine === "custom-image"
            ? report.presets?.find((entry) => entry.id === model.modelId)
            : undefined;
        return (
          <ModelRow
            key={`${model.engine}:${model.modelId}`}
            model={model}
            engineReport={engineReport}
            hardware={hardware}
            savedProfile={profileFor(profiles, stateRow.workerId, model.engine, model.modelId)}
            actionsDisabled={
              actionsDisabled || (model.engine === "hipfire" && engineReport?.available === false)
            }
            pending={pendingAction !== null}
            registering={registeringKey === `${stateRow.workerId}:${model.engine}:${model.modelId}`}
            sameDigestCount={model.digest ? (digestCounts.get(model.digest) ?? 1) : 1}
            profileDrift={profileDriftFor(profiles, stateRow.workerId, model)}
            backendChips={chips}
            failedOperation={failedOperation}
            multipleEngines={multipleEngines}
            loadedCopies={loadedCopies}
            showModelShare={loadedModels.length > 1}
            onOpenGroupDialog={(mode) => onOpenGroupDialog(mode, model, group)}
            sudoCredentialStored={report.sudoCredentialStored ?? false}
            onToggleLoad={() => onToggleModel(model, engineReport)}
            onInstallBackend={
              engineReport ? () => onInstallBackend(engineReport, declarationTarget) : undefined
            }
            onOpenDialog={(mode) => onOpenModelDialog(mode, model, engineReport)}
            onRegister={() => onRegister(model, engineReport)}
            onRemove={() => onRemove(model)}
            onUninstallPreset={
              preset && engineReport
                ? () => onUninstallPreset(model, engineReport, preset)
                : undefined
            }
          />
        );
      })}
      {sortedModels.length === 0 && report.engines.length > 0 && !recovery && !startingHipfire ? (
        <RowBlock className="text-sm text-muted-foreground">
          No models on this Worker yet — pull one to get started.
        </RowBlock>
      ) : null}
    </GroupList>
  );
}

/** Saved profile context differs from the context the Worker reports running. */
function profileDriftFor(
  profiles: readonly LocalAiProfileRow[],
  workerId: string,
  model: LocalAiModelReport,
): boolean {
  const saved = profiles.find(
    (row) =>
      row.workerId === workerId && row.engine === model.engine && row.modelId === model.modelId,
  )?.profile.contextLength;
  return saved !== undefined && model.contextLength !== undefined && saved !== model.contextLength;
}

/**
 * A fixed error code as a sentence with a next step; the raw code stays secondary. When the
 * failure is fixable from its own pop-up (`onInstall` given — a sudo-required or unavailable
 * installable backend), the note shrinks to title plus that button: the description and exact
 * steps live inside the install pop-up it opens. Without a pop-up the detail stays inline,
 * with any backend hint appended. When the Worker captured engine output for the failure
 * (`detail`), a "View engine output" button opens it as terminal text in a pop-up.
 */
function ErrorNote({
  code,
  hint,
  onInstall,
  detail,
  detailTitle,
}: {
  code: string;
  hint?: string;
  onInstall?: () => void;
  /** Bounded engine-output excerpt for this failure, when the Worker captured one. */
  detail?: string[];
  /** What failed, named inside the engine-output pop-up. */
  detailTitle?: string;
}) {
  const described = describeLocalAiError(code);
  const [outputOpen, setOutputOpen] = useState(false);
  const hasDetail = detail !== undefined && detail.length > 0;
  const outputButton = hasDetail ? (
    <Button variant="outline" size="xs" onClick={() => setOutputOpen(true)}>
      View engine output
    </Button>
  ) : null;
  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      <span className="text-[13px] leading-snug font-medium text-destructive">
        {described.title}
      </span>
      {onInstall ? (
        <span className="flex flex-wrap gap-1.5">
          <Button variant="outline" size="xs" onClick={onInstall}>
            {code === "LOCAL_AI_SUDO_REQUIRED" ? "Install with password…" : "Install…"}
          </Button>
          {outputButton}
        </span>
      ) : (
        <>
          {/* The generic code's text claims no output was captured — false beside the excerpt
              button when one exists (a fallback line counts), so it yields to the button. */}
          {code === "LOCAL_AI_FAILED" && hasDetail ? null : (
            <span className="text-xs leading-snug text-muted-foreground">{described.detail}</span>
          )}
          {hint ? (
            <span className="text-xs leading-snug text-muted-foreground">
              Do it yourself: {hint}
            </span>
          ) : null}
          {outputButton ? <span>{outputButton}</span> : null}
        </>
      )}
      <span className="font-mono text-[11px] text-subtle-foreground">{code}</span>
      {outputOpen && hasDetail ? (
        <LocalAiOutputDialog
          title={detailTitle ?? "This operation"}
          code={code}
          detail={detail}
          onOpenChange={setOutputOpen}
        />
      ) : null}
    </span>
  );
}

/** Exact owner steps for a sudo-required failure on one backend, or `null` for other codes. */
function sudoHintFor(
  code: string | undefined,
  engine: LocalAiEngine,
  reason: string | undefined,
  sudoCredentialStored = false,
): string | null {
  return code === "LOCAL_AI_SUDO_REQUIRED"
    ? installHintFor(engine, false, reason, sudoCredentialStored)
    : null;
}

function ModelRow({
  model,
  engineReport,
  hardware,
  savedProfile,
  actionsDisabled,
  pending,
  registering,
  sameDigestCount,
  profileDrift,
  backendChips,
  failedOperation,
  multipleEngines,
  loadedCopies,
  showModelShare,
  onOpenGroupDialog,
  sudoCredentialStored,
  onToggleLoad,
  onOpenDialog,
  onRegister,
  onRemove,
  onUninstallPreset,
  onInstallBackend,
}: {
  model: LocalAiModelReport;
  engineReport?: LocalAiEngineReport;
  hardware?: LocalAiHardwareFigures;
  savedProfile?: LocalAiProfileRow["profile"];
  actionsDisabled: boolean;
  pending: boolean;
  registering: boolean;
  sameDigestCount: number;
  profileDrift: boolean;
  backendChips: BackendChip[];
  /** The newest failed operation against any instance of these weights, carried on this row. */
  failedOperation?: LocalAiOperationReport;
  /** More than one backend can serve this entry: its Load… pop-up carries an engine selector. */
  multipleEngines?: boolean;
  /** Loaded copies of these weights on this Worker; several open the unload selector instead. */
  loadedCopies?: number;
  showModelShare: boolean;
  onOpenGroupDialog?: (mode: "load" | "unload") => void;
  /** The Worker reports a stored sudo password (names it in sudo hints when it evidently failed). */
  sudoCredentialStored?: boolean;
  onToggleLoad: () => void;
  onOpenDialog: (mode: "load" | "configure") => void;
  onRegister: () => void;
  onRemove: () => void;
  /** Full preset deletion (container + image + cached weights); replaces Remove… on presets. */
  onUninstallPreset?: () => void;
  /** Opens this backend's install pop-up from its error note; absent without a backend report. */
  onInstallBackend?: () => void;
}) {
  const status = modelStatus(model.state);
  const endpoint = model.endpoint ?? engineReport?.endpoint;
  const upstreamModelId = model.endpoint?.upstreamModelId ?? model.modelId;
  const served = model.contextLength ?? endpoint?.contextLength;
  const nonLoopback = endpoint !== undefined && !endpointIsLoopback(endpoint.url);
  const busy = pending || actionsDisabled;
  const loaded = model.state === "loaded";
  const inFlight =
    model.state === "pulling" ||
    model.state === "starting" ||
    model.state === "stopping" ||
    model.state === "removing";
  const multipleLoaded = (loadedCopies ?? 1) > 1;
  const unloadUnsupported = !multipleLoaded && engineReport?.unloadSupport === "unsupported";
  const reviewUnload = model.engine === "hipfire" || multipleLoaded;
  let loadTitle = "Configure and load this model";
  if (model.state === "failed") loadTitle = "Retry the load with configuration";
  else if (multipleEngines === true) loadTitle = "Choose an engine and load this model";
  const registerable = isRegisterable(model, engineReport);
  const title = model.name ?? model.modelId;
  const monoParts = [
    upstreamModelId !== title ? upstreamModelId : undefined,
    model.format !== model.engine ? model.format : undefined,
    model.quantVariant,
    model.sizeBytes !== undefined ? formatBytes(model.sizeBytes) : undefined,
    served ? formatContextLength(served) : undefined,
    !served && model.trainedMaxContext
      ? `Max ${formatContextLength(model.trainedMaxContext)}`
      : undefined,
  ].filter(Boolean);
  const monoLine = monoParts.join(" · ");
  // One capability cue, only when the model is not plain chat — the row stays quiet otherwise.
  let capabilityCue: string | null = null;
  if (!model.capabilitiesKnown) {
    capabilityCue = "Unknown capability";
  } else if (model.capabilities.length === 0) {
    capabilityCue = "Catalogue only";
  } else if (!(model.capabilities.includes("chat") && model.capabilities.length === 1)) {
    const labels = model.capabilities.map(capabilityLabel).join(" · ");
    capabilityCue = model.capabilities.includes("chat") ? labels : `${labels} · Catalogue only`;
  }
  const estimate = modelFootprint(model, engineReport, savedProfile);
  const basis = estimate.maxBytes ?? estimate.minBytes;
  const modelVram = hardware?.vramBytes;
  const fitPercent =
    basis !== undefined && modelVram !== undefined && modelVram > 0
      ? (basis / modelVram) * 100
      : undefined;
  let spillCue: { text: string; tone: "elevated" | "critical" } | null = null;
  if (basis !== undefined && modelVram !== undefined && basis > modelVram) {
    spillCue =
      model.engine !== "hipfire" &&
      hardware?.freeRamBytes !== undefined &&
      basis <= modelVram + hardware.freeRamBytes
        ? {
            text: `~${formatBytes(basis - modelVram)} would spill from VRAM to system RAM`,
            tone: "elevated",
          }
        : {
            text: `Estimated footprint exceeds VRAM by ${formatBytes(basis - modelVram)}`,
            tone: "critical",
          };
  }
  const loadCue = loaded ? concurrencyCue(model) : null;
  // Hipfire's daemon unloads idle models itself; name it on the row so the flip to
  // Unloaded (or a short-lived Loaded) has a visible cause and a place to change it.
  const idleCue = hipfireIdleCue({
    engine: model.engine,
    state: model.state,
    engineAvailable: engineReport?.available,
    idleTimeoutSeconds:
      savedProfile?.engine === "hipfire" ? savedProfile.idleTimeoutSeconds : undefined,
  });
  // The newest failed operation against this entry is the failure to show — its code wins over
  // any stale model-reported code — with its captured engine output riding the same note.
  const effectiveErrorCode = failedOperation?.errorCode ?? model.errorCode;
  const hint =
    sudoHintFor(
      effectiveErrorCode,
      failedOperation?.engine ?? model.engine,
      engineReport?.reason,
      sudoCredentialStored ?? false,
    ) ??
    trustRemoteCodeHint(failedOperation?.detail) ??
    extensibleKvCacheHint(failedOperation?.detail) ??
    invalidParserHint(failedOperation?.detail) ??
    kvCacheSpaceHint(failedOperation?.detail) ??
    undefined;
  const errorInstall =
    onInstallBackend &&
    engineReport &&
    (failedOperation === undefined || failedOperation.engine === model.engine) &&
    (effectiveErrorCode === "LOCAL_AI_SUDO_REQUIRED" ||
      effectiveErrorCode === "LOCAL_AI_ENGINE_UNAVAILABLE") &&
    showInstallFor(engineReport)
      ? onInstallBackend
      : undefined;
  const failedOperationLabel = failedOperation
    ? [
        sentenceCase(failedOperation.kind),
        failedOperation.modelId,
        failedOperation.engine ? engineDisplayName(failedOperation.engine) : undefined,
      ]
        .filter(Boolean)
        .join(" · ")
    : undefined;

  return (
    <Row
      title={<span title={title}>{title}</span>}
      tag={capabilityCue ?? undefined}
      description={
        // `whitespace-normal`: the Row wrapper truncates (nowrap) for one-line descriptions,
        // but this row's description is stacked prose (chips, cues, the failure note) that
        // must wrap — otherwise the failure guidance clips mid-sentence at the panel edge.
        // The mono facts line keeps its own `truncate` below.
        <span className="flex min-w-0 flex-col gap-1 whitespace-normal">
          <span className="flex flex-wrap items-center gap-1">
            {backendChips.map((chip) => (
              <Tag key={chip.engine} className={cn(chip.kind === "present" && "text-foreground")}>
                {chip.engine === model.engine &&
                chip.kind === "present" &&
                model.state !== "unknown"
                  ? engineDisplayName(chip.engine)
                  : chip.label}
              </Tag>
            ))}
            {profileDrift ? <Tag>Profile differs</Tag> : null}
            {sameDigestCount > 1 ? (
              <span className="text-xs text-muted-foreground">
                Also on {sameDigestCount} workers
              </span>
            ) : null}
          </span>
          {monoLine ? (
            <span className="truncate font-mono text-[13px] tabular-nums" title={monoLine}>
              {monoLine}
            </span>
          ) : null}
          {loaded && model.engine === "hipfire" ? (
            <span className="text-xs text-muted-foreground tabular-nums">
              {hipfireBreakdown(estimate)}
            </span>
          ) : null}
          {loaded && showModelShare && fitPercent !== undefined && basis !== undefined ? (
            <span className="block max-w-56 pt-0.5">
              <LocalAiMeter
                thin
                percent={fitPercent}
                label="Full context"
                valueText={`${estimate.known ? "~" : "At least "}${formatBytes(basis)}`}
                stale={actionsDisabled}
              />
            </span>
          ) : null}
          {spillCue && (!loaded || showModelShare) ? (
            <span
              className={cn(
                "flex items-center gap-1 text-xs",
                spillCue.tone === "critical" ? "text-destructive" : "text-signal-awaiting",
              )}
            >
              <TriangleAlertIcon className="size-3.5 shrink-0" />
              {spillCue.text}
            </span>
          ) : null}
          {loadCue ? (
            <span
              className={cn(
                "flex items-center gap-1 text-xs tabular-nums",
                loadCue.tone === "critical" && "text-destructive",
                loadCue.tone === "elevated" && "text-signal-awaiting",
                loadCue.tone === "normal" && "text-muted-foreground",
              )}
            >
              <UsersIcon className="size-3.5 shrink-0" />
              {loadCue.text}
            </span>
          ) : null}
          {idleCue ? (
            <span className="flex items-center gap-1 text-xs text-muted-foreground">
              <ClockIcon className="size-3.5 shrink-0" />
              {idleCue}
            </span>
          ) : null}
          {nonLoopback ? <span className="text-xs">Non-loopback bind (owner opt-in)</span> : null}
          {effectiveErrorCode ? (
            <ErrorNote
              code={effectiveErrorCode}
              hint={hint}
              onInstall={errorInstall}
              detail={failedOperation?.detail}
              detailTitle={failedOperationLabel}
            />
          ) : null}
        </span>
      }
    >
      <AgentStatus state={status.state} label={status.label} />
      {loaded ? (
        <Button
          variant="outline"
          size="sm"
          disabled={busy || unloadUnsupported}
          title={unloadUnsupported ? "Unload unsupported on this backend" : undefined}
          onClick={reviewUnload ? () => onOpenGroupDialog?.("unload") : onToggleLoad}
        >
          {reviewUnload ? "Unload…" : "Unload"}
        </Button>
      ) : (
        <Button
          variant="outline"
          size="sm"
          disabled={busy || inFlight}
          title={loadTitle}
          onClick={() =>
            multipleEngines === true ? onOpenGroupDialog?.("load") : onOpenDialog("load")
          }
        >
          Load…
        </Button>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            disabled={busy}
            aria-label={`Actions for ${title}`}
          >
            <MoreHorizontalIcon />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem disabled={busy} onSelect={() => onOpenDialog("configure")}>
            <SlidersHorizontalIcon />
            Default loads…
          </DropdownMenuItem>
          {registerable ? (
            <DropdownMenuItem
              disabled={busy || registering}
              title="Register this endpoint as a Gateway provider (zero pricing)"
              onSelect={onRegister}
            >
              {registering ? <Spinner /> : <GlobeIcon />}
              Register…
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuSeparator />
          {onUninstallPreset !== undefined ? (
            <DropdownMenuItem variant="destructive" onSelect={onUninstallPreset}>
              <Trash2Icon />
              Uninstall…
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem variant="destructive" onSelect={onRemove}>
              <Trash2Icon />
              Remove…
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </Row>
  );
}

/** One reported long-running operation: status dot plus progress when the Worker sizes it. */
function OperationRow({
  operation,
  hint,
  onInstall,
}: {
  operation: LocalAiOperationReport;
  hint?: string;
  onInstall?: () => void;
}) {
  const status = operationStatus(operation);
  const label = [
    sentenceCase(operation.kind),
    operation.modelId,
    operation.engine ? engineDisplayName(operation.engine) : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  let progress: ReactNode;
  if (operation.progressPercent !== undefined) {
    progress = (
      <>
        <Progress value={operation.progressPercent} className="w-24 shrink-0" />
        <span className="text-xs text-muted-foreground tabular-nums">
          {Math.round(operation.progressPercent)}%
        </span>
      </>
    );
  } else if (operation.state === "pending" || operation.state === "running") {
    progress = <Spinner />;
  } else {
    progress = null;
  }
  return (
    <RowBlock>
      <div className="flex min-w-0 items-center gap-3">
        <AgentStatus state={status.state} label={status.label} />
        <span className="min-w-0 flex-1 truncate text-sm" title={label}>
          {label}
        </span>
        {progress}
        {operation.errorCode ? (
          <span className="min-w-0 max-w-72">
            <ErrorNote
              code={operation.errorCode}
              hint={hint}
              onInstall={onInstall}
              detail={operation.detail}
              detailTitle={label}
            />
          </span>
        ) : null}
      </div>
    </RowBlock>
  );
}
