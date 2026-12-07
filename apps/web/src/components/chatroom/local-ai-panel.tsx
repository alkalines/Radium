import { Fragment, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CpuIcon,
  MoreHorizontalIcon,
  PlusIcon,
  ServerIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
} from "lucide-react";
import { toast } from "sonner";

import type {
  LocalAiCommandKind,
  LocalAiCommandPayload,
  LocalAiEngineReport,
  LocalAiModelReport,
  LocalAiOperationReport,
} from "contracts/local-ai/contract";
import type { LocalAiEngine } from "contracts/local-ai/profiles";
import { isWorkerOnline } from "contracts/worker/presence";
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
  capabilityLabel,
  effectiveContextFor,
  endpointIsLoopback,
  engineDisplayName,
  engineStatus,
  formatBytes,
  formatContextLength,
  isRegisterable,
  modelSlugFor,
  modelStatus,
  operationStatus,
  providerSlugFor,
  type LocalAiStatus,
} from "./local-ai-preflight";
import { LocalAiPullDialog, type QueueLocalAiCommand } from "./local-ai-pull-dialog";
import { LocalAiTuneDialog } from "./local-ai-tune-dialog";

type WorkerSummary = RouterOutputs["workers"]["list"][number];
type LocalAiStateRow = RouterOutputs["workers"]["localAi"]["state"][number];
type LocalAiProfileRow = RouterOutputs["workers"]["localAi"]["profiles"][number];
type LocalAiCommandSummary = RouterOutputs["workers"]["localAi"]["commands"][number];

type TuneTarget = {
  workerId: string;
  workerName: string;
  engine: LocalAiEngine;
  modelId?: string;
  modelName?: string;
  profile?: LocalAiProfileRow["profile"];
  currentContextLength?: number;
};

type RemoveTarget = {
  workerId: string;
  workerName: string;
  model: LocalAiModelReport;
};

/** The unsigned engine hint a queue call carries beside the sealed payload, when it has one. */
function commandEngineHint(command: LocalAiCommandPayload): LocalAiEngine | undefined {
  switch (command.kind) {
    case "retune":
      return command.profile.engine;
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

/** Command-row status as a RunState, mapped once here beside the other local-AI mappings. */
function commandSummaryStatus(status: LocalAiCommandSummary["status"]): LocalAiStatus {
  switch (status) {
    case "pending":
      return { state: "queued", label: "Queued" };
    case "claimed":
      return { state: "executing", label: "Running" };
    case "done":
      return { state: "succeeded", label: "Done" };
    case "failed":
      return { state: "failed", label: "Failed" };
  }
}

function sentenceCase(value: string): string {
  return value.length > 0 ? `${value[0]?.toUpperCase() ?? ""}${value.slice(1)}` : value;
}

/**
 * Settings → Local AI: per-Worker engine availability and model catalogue from the Worker's
 * bounded reports, with signed load/unload/remove/tune commands and one-click registration of
 * chat-capable OpenAI-compatible endpoints as ordinary Gateway providers (explicit zero
 * pricing, dummy mandatory credential). Nothing registers automatically. Drift shown here is
 * the simplified honest check: a saved profile's context differing from the context the Worker
 * currently reports running.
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
  const commandsQuery = useQuery(
    trpc.workers.localAi.commands.queryOptions(
      { workspace: workspaceId ?? "", limit: 50 },
      { enabled: canManage },
    ),
  );
  const workersQuery = useQuery(trpc.workers.list.queryOptions(ownerInput, { enabled: canManage }));
  const credentialsQuery = useQuery(
    trpc.gateway.credentials.list.queryOptions(ownerInput, { enabled: canManage }),
  );

  const queueMutation = useMutation(
    trpc.workers.localAi.queue.mutationOptions({
      onSuccess: () => queryClient.invalidateQueries(trpc.workers.localAi.pathFilter()),
    }),
  );
  const importProvider = useMutation(trpc.gateway.providers.import.mutationOptions(gatewayRefresh));
  const createCredential = useMutation(
    trpc.gateway.credentials.create.mutationOptions(gatewayRefresh),
  );

  const now = useWorkerPresenceClock();
  const [pullOpen, setPullOpen] = useState(false);
  const [tuneTarget, setTuneTarget] = useState<TuneTarget | null>(null);
  const [removeTarget, setRemoveTarget] = useState<RemoveTarget | null>(null);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [registeringKey, setRegisteringKey] = useState<string | null>(null);

  const workers = workersQuery.data ?? [];
  const onlineWorkers = workers.filter(
    (worker) => worker.status === "active" && now > 0 && isWorkerOnline(worker.lastSeenAt, now),
  );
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
   * Seals, signs, and queues one command. Signing failures (locked keys, unpaired Worker) toast
   * here so every caller shares them; successes stay silent for the caller to announce.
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
      if (error instanceof KeysLockedError) {
        toast.error("Unlock your keys to queue commands on this Worker.");
      } else {
        toast.error(errorMessage(error, "Could not queue the command."));
      }
      return false;
    } finally {
      setPendingAction(null);
    }
  };

  async function toggleModelState(
    workerId: string,
    model: LocalAiModelReport,
    engineReport?: LocalAiEngineReport,
  ) {
    if (pendingAction) return;
    const loaded = model.state === "loaded";
    const stopMapped = engineReport?.unloadSupport === "stop-mapped";
    let kind: LocalAiCommandKind;
    if (loaded) kind = stopMapped ? "stop" : "unload";
    else kind = stopMapped ? "start" : "load";
    const queued = await queueCommand(
      workerId,
      { kind, engine: model.engine, modelId: model.modelId },
      { engine: model.engine },
    );
    if (queued) {
      toast.success(`${loaded ? "Unload" : "Load"} queued for ${model.name ?? model.modelId}.`);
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
      toast.success(`Remove queued for ${model.name ?? model.modelId}.`);
      setRemoveTarget(null);
    }
  }

  /**
   * One-click registration through the ordinary Gateway provider path: an OpenAI-compatible
   * provider at the reported endpoint plus the dummy credential local unauthenticated engines
   * require, offering the catalogue slug at the effective served context with explicit zero
   * pricing. Re-registering updates the offer (the import upserts by slug).
   */
  async function registerModel(
    workerId: string,
    workerName: string,
    model: LocalAiModelReport,
    engineReport?: LocalAiEngineReport,
  ) {
    if (!workspaceId || registeringKey || pendingAction) return;
    const endpoint = model.endpoint ?? engineReport?.endpoint;
    if (!endpoint || endpoint.kind !== "openai-compatible" || !endpoint.url) return;
    const key = `${workerId}:${model.engine}:${model.modelId}`;
    const slug = providerSlugFor(model.engine, workerId);
    const upstreamModelId = endpoint.upstreamModelId ?? model.modelId;
    const catalogueSlug = modelSlugFor(upstreamModelId);
    const displayName = model.name ?? upstreamModelId;
    setRegisteringKey(key);
    try {
      await importProvider.mutateAsync({
        workspace: workspaceId,
        provider: {
          slug,
          name: `${engineDisplayName(model.engine)} on ${workerName}`.slice(0, 128),
          npm: "@ai-sdk/openai-compatible",
          env: ["API_KEY"],
          api: endpoint.url,
          enabled: true,
        },
        models: [
          {
            global: {
              name: displayName,
              slug: catalogueSlug,
              launch_date: Date.now(),
              type: "chat",
              description: "",
              reasoning: false,
              features: {},
              architecture: {
                input_modalities: ["text"],
                output_modalities: ["text"],
                tokenizer: "other",
              },
              author: authorForUpstream(upstreamModelId, model.engine),
            },
            provider: {
              model: catalogueSlug,
              upstream_model_id: upstreamModelId,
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
              supported_parameters: [],
              moderated: false,
            },
          },
        ],
      });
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
          toast.error(
            `Registered ${displayName}, but its dummy credential could not be created: ${errorMessage(credentialError, "unknown error")}`,
          );
          return;
        }
      }
      toast.success(`Registered ${displayName} as a local provider.`);
    } catch (error) {
      toast.error(errorMessage(error, "Could not register this model."));
    } finally {
      setRegisteringKey(null);
    }
  }

  function profileFor(workerId: string, engine: LocalAiEngine, modelId?: string) {
    return profiles.find(
      (row) =>
        row.workerId === workerId && row.engine === engine && row.modelId === (modelId ?? null),
    );
  }

  return (
    <>
      <WorkspacePageHeader
        title="Local AI"
        description="Engines and models on your Workers. Pulling never registers a model; Gateway registration is explicit."
        action={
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
        stateRows.map((row) => (
          <WorkerGroup
            key={row.workerId}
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
              void registerModel(
                row.workerId,
                workers.find((entry) => entry.workerId === row.workerId)?.name ??
                  row.workerId.slice(0, 8),
                model,
                engineReport,
              )
            }
            onTuneModel={(model) =>
              setTuneTarget({
                workerId: row.workerId,
                workerName:
                  workers.find((entry) => entry.workerId === row.workerId)?.name ??
                  row.workerId.slice(0, 8),
                engine: model.engine,
                modelId: model.modelId,
                modelName: model.name,
                profile:
                  profileFor(row.workerId, model.engine, model.modelId)?.profile ??
                  profileFor(row.workerId, model.engine)?.profile,
                currentContextLength: model.contextLength,
              })
            }
            onTuneEngine={(engineReport) =>
              setTuneTarget({
                workerId: row.workerId,
                workerName:
                  workers.find((entry) => entry.workerId === row.workerId)?.name ??
                  row.workerId.slice(0, 8),
                engine: engineReport.engine,
                profile: profileFor(row.workerId, engineReport.engine)?.profile,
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
          />
        ))
      )}

      <RecentCommands commands={commandsQuery.data} />

      {pullOpen ? (
        <LocalAiPullDialog
          workspaceId={workspaceId}
          onlineWorkers={onlineWorkers}
          queueCommand={queueCommand}
          onOpenChange={setPullOpen}
        />
      ) : null}

      {tuneTarget ? (
        <LocalAiTuneDialog
          workspaceId={workspaceId}
          workerId={tuneTarget.workerId}
          workerName={tuneTarget.workerName}
          engine={tuneTarget.engine}
          {...(tuneTarget.modelId ? { modelId: tuneTarget.modelId } : {})}
          {...(tuneTarget.modelName ? { modelName: tuneTarget.modelName } : {})}
          {...(tuneTarget.profile ? { initialProfile: tuneTarget.profile } : {})}
          {...(tuneTarget.currentContextLength !== undefined
            ? { currentContextLength: tuneTarget.currentContextLength }
            : {})}
          queueCommand={queueCommand}
          onOpenChange={(open) => {
            if (!open) setTuneTarget(null);
          }}
        />
      ) : null}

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
  stateRow,
  worker,
  now,
  profiles,
  digestCounts,
  pendingAction,
  registeringKey,
  onToggleModel,
  onRegister,
  onTuneModel,
  onTuneEngine,
  onRemove,
}: {
  stateRow: LocalAiStateRow;
  worker?: WorkerSummary;
  now: number;
  profiles: readonly LocalAiProfileRow[];
  digestCounts: Map<string, number>;
  pendingAction: string | null;
  registeringKey: string | null;
  onToggleModel: (model: LocalAiModelReport, engineReport?: LocalAiEngineReport) => void;
  onRegister: (model: LocalAiModelReport, engineReport?: LocalAiEngineReport) => void;
  onTuneModel: (model: LocalAiModelReport) => void;
  onTuneEngine: (engineReport: LocalAiEngineReport) => void;
  onRemove: (model: LocalAiModelReport) => void;
}) {
  const workerName = worker?.name ?? stateRow.workerId.slice(0, 8);
  const offline = now > 0 && worker !== undefined && !isWorkerOnline(worker.lastSeenAt, now);
  const actionsDisabled = stateRow.stale || offline;
  const report = stateRow.report;
  const description = (
    <span className="flex flex-wrap items-center gap-2">
      <span>{reportedLabel(stateRow.observedAt, now, stateRow.stale)}</span>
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

  const renderedModelIds = new Set<string>();
  for (const engineReport of report.engines) {
    for (const model of report.models) {
      if (model.engine === engineReport.engine) renderedModelIds.add(model.modelId);
    }
  }
  const orphanModels = report.models.filter((model) => !renderedModelIds.has(model.modelId));

  return (
    <GroupList title={workerName} description={description}>
      {report.operations.map((operation) => (
        <OperationRow key={operation.clientId} operation={operation} />
      ))}
      {report.engines.length === 0 ? (
        <RowBlock>
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <CpuIcon />
              </EmptyMedia>
              <EmptyTitle>No engines detected</EmptyTitle>
              <EmptyDescription>
                Install Docker Model Runner, Ollama, vLLM, or Hipfire on this Worker. Radium does
                not install engines.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        </RowBlock>
      ) : null}
      {report.engines.map((engineReport) => (
        <Fragment key={engineReport.engine}>
          <EngineRow
            engineReport={engineReport}
            actionsDisabled={actionsDisabled || pendingAction !== null}
            onTune={() => onTuneEngine(engineReport)}
          />
          {report.models
            .filter((model) => model.engine === engineReport.engine)
            .map((model) => (
              <ModelRow
                key={model.modelId}
                model={model}
                engineReport={engineReport}
                actionsDisabled={actionsDisabled}
                pending={pendingAction !== null}
                registering={
                  registeringKey === `${stateRow.workerId}:${model.engine}:${model.modelId}`
                }
                sameDigestCount={model.digest ? (digestCounts.get(model.digest) ?? 1) : 1}
                profileDrift={profileDriftFor(profiles, stateRow.workerId, model)}
                onToggleLoad={() => onToggleModel(model, engineReport)}
                onRegister={() => onRegister(model, engineReport)}
                onRetune={() => onTuneModel(model)}
                onRemove={() => onRemove(model)}
              />
            ))}
          {report.models.some((model) => model.engine === engineReport.engine) ? null : (
            <RowBlock className="pl-7 text-sm text-muted-foreground">
              No models on this engine yet.
            </RowBlock>
          )}
        </Fragment>
      ))}
      {orphanModels.map((model) => (
        <ModelRow
          key={model.modelId}
          model={model}
          actionsDisabled={actionsDisabled}
          pending={pendingAction !== null}
          registering={registeringKey === `${stateRow.workerId}:${model.engine}:${model.modelId}`}
          sameDigestCount={model.digest ? (digestCounts.get(model.digest) ?? 1) : 1}
          profileDrift={profileDriftFor(profiles, stateRow.workerId, model)}
          onToggleLoad={() => onToggleModel(model)}
          onRegister={() => onRegister(model)}
          onRetune={() => onTuneModel(model)}
          onRemove={() => onRemove(model)}
        />
      ))}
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

function EngineRow({
  engineReport,
  actionsDisabled,
  onTune,
}: {
  engineReport: LocalAiEngineReport;
  actionsDisabled: boolean;
  onTune: () => void;
}) {
  const status = engineStatus(engineReport.available);
  const endpoint = engineReport.endpoint;
  const nonLoopback = endpoint !== undefined && !endpointIsLoopback(endpoint.url);
  const parts = [
    engineReport.version,
    engineReport.storeRoot,
    engineReport.storeBytes !== undefined ? formatBytes(engineReport.storeBytes) : undefined,
    engineReport.reason ? `reason: ${engineReport.reason}` : undefined,
  ].filter(Boolean);
  const line = parts.join(" · ");

  return (
    <Row
      icon={CpuIcon}
      title={engineDisplayName(engineReport.engine)}
      tag={engineReport.available ? "Available" : "Unavailable"}
      description={
        line || nonLoopback ? (
          <span className="flex min-w-0 flex-col gap-0.5">
            {line ? (
              <span className="truncate font-mono text-[13px] tabular-nums" title={line}>
                {line}
              </span>
            ) : null}
            {nonLoopback ? <span className="text-xs">Non-loopback bind (owner opt-in)</span> : null}
          </span>
        ) : undefined
      }
    >
      <AgentStatus state={status.state} label={status.label} />
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            disabled={actionsDisabled}
            aria-label={`${engineDisplayName(engineReport.engine)} actions`}
          >
            <MoreHorizontalIcon />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={onTune}>
            <SlidersHorizontalIcon />
            Tune engine…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </Row>
  );
}

function ModelRow({
  model,
  engineReport,
  actionsDisabled,
  pending,
  registering,
  sameDigestCount,
  profileDrift,
  onToggleLoad,
  onRegister,
  onRetune,
  onRemove,
}: {
  model: LocalAiModelReport;
  engineReport?: LocalAiEngineReport;
  actionsDisabled: boolean;
  pending: boolean;
  registering: boolean;
  sameDigestCount: number;
  profileDrift: boolean;
  onToggleLoad: () => void;
  onRegister: () => void;
  onRetune: () => void;
  onRemove: () => void;
}) {
  const status = modelStatus(model.state);
  const endpoint = model.endpoint ?? engineReport?.endpoint;
  const upstreamModelId = model.endpoint?.upstreamModelId ?? model.modelId;
  const effectiveRaw = endpoint?.contextLength ?? model.contextLength ?? model.trainedMaxContext;
  const nonLoopback = endpoint !== undefined && !endpointIsLoopback(endpoint.url);
  const busy = pending || actionsDisabled;
  const loaded = model.state === "loaded";
  const inFlight =
    model.state === "pulling" ||
    model.state === "starting" ||
    model.state === "stopping" ||
    model.state === "removing";
  const unloadUnsupported = loaded && engineReport?.unloadSupport === "unsupported";
  const registerable = isRegisterable(model, engineReport);
  const monoParts = [
    upstreamModelId,
    model.format,
    model.architecture,
    model.quantVariant,
    formatBytes(model.sizeBytes),
    model.storePath ?? model.storeRoot,
    `ctx ${formatContextLength(effectiveRaw)}`,
  ].filter(Boolean);
  const monoLine = monoParts.join(" · ");
  const title = model.name ?? model.modelId;

  return (
    <Row
      className="pl-7"
      title={<span title={title}>{title}</span>}
      description={
        <span className="flex min-w-0 flex-col gap-1">
          <span className="flex flex-wrap items-center gap-1">
            {model.capabilitiesKnown ? (
              model.capabilities.map((capability) => (
                <Tag key={capability}>{capabilityLabel(capability)}</Tag>
              ))
            ) : (
              <Tag>Unknown capability</Tag>
            )}
            {model.capabilities.includes("chat") ? null : <Tag>Catalogue only</Tag>}
            {profileDrift ? <Tag>Profile differs</Tag> : null}
            {sameDigestCount > 1 ? (
              <span className="text-xs text-muted-foreground">
                Also on {sameDigestCount} workers
              </span>
            ) : null}
          </span>
          <span className="truncate font-mono text-[13px] tabular-nums" title={monoLine}>
            {monoLine}
          </span>
          {nonLoopback ? <span className="text-xs">Non-loopback bind (owner opt-in)</span> : null}
          {model.errorCode ? (
            <span className="font-mono text-[13px] text-destructive">{model.errorCode}</span>
          ) : null}
        </span>
      }
    >
      <AgentStatus state={status.state} label={status.label} />
      <Button
        variant="outline"
        size="sm"
        disabled={busy || inFlight || unloadUnsupported}
        title={unloadUnsupported ? "Unload unsupported on this engine" : undefined}
        onClick={onToggleLoad}
      >
        {loaded ? "Unload" : "Load"}
      </Button>
      {registerable ? (
        <Button
          variant="outline"
          size="sm"
          disabled={busy || registering}
          title="Register this endpoint as a Gateway provider (zero pricing)"
          onClick={onRegister}
        >
          {registering ? <Spinner data-icon="inline-start" /> : null}
          Register
        </Button>
      ) : null}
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
          <DropdownMenuItem onSelect={onRetune}>
            <SlidersHorizontalIcon />
            Retune…
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={onRemove}>
            <Trash2Icon />
            Remove…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </Row>
  );
}

/** One reported long-running operation: status dot plus progress when the Worker sizes it. */
function OperationRow({ operation }: { operation: LocalAiOperationReport }) {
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
          <span className="font-mono text-[13px] text-destructive">{operation.errorCode}</span>
        ) : null}
      </div>
    </RowBlock>
  );
}

/** Recent queued commands for this workspace, newest first; payloads never leave the server. */
function RecentCommands({ commands }: { commands: readonly LocalAiCommandSummary[] | undefined }) {
  if (commands === undefined) {
    return (
      <GroupList title="Recent commands">
        <RowBlock>
          <Skeleton className="h-8" />
        </RowBlock>
      </GroupList>
    );
  }
  if (commands.length === 0) return null;
  return (
    <GroupList title="Recent commands">
      {commands.map((command) => {
        const status = commandSummaryStatus(command.status);
        const when = new Intl.DateTimeFormat(undefined, {
          dateStyle: "medium",
          timeStyle: "short",
        }).format(new Date(command.createdAt));
        const line = [
          command.engine ? engineDisplayName(command.engine) : undefined,
          command.clientId.slice(0, 8),
          when,
        ]
          .filter(Boolean)
          .join(" · ");
        return (
          <Row
            key={command.id}
            title={sentenceCase(command.kind)}
            tag={command.errorCode ?? undefined}
            description={
              <span className="truncate font-mono text-[13px] tabular-nums" title={line}>
                {line}
              </span>
            }
          >
            <AgentStatus state={status.state} label={status.label} />
          </Row>
        );
      })}
    </GroupList>
  );
}
