import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";

import type {
  ChatWorkerSelection,
  ChatWorkerSelectionInput,
  ChatWorkerTool,
} from "contracts/worker/chat-tools";
import { WORKER_HEARTBEAT_INTERVAL_MS } from "contracts/worker/presence";
import { useWorkerPresenceClock } from "@/components/workspaces/worker-presence";
import { useTRPC } from "@/lib/use-trpc";
import { cn } from "@/lib/utils";
import {
  agentAvailability,
  builtInAgent,
  workspaceAgents,
  type SessionAgent,
  type SessionProject,
} from "./agents";
import { ProjectPicker, RunTargetPicker, SessionProjectTile } from "./run-target-picker";
import { SessionBranch } from "./session-branch";

const plainLabelClassName = "inline-flex h-6 min-w-0 items-center gap-1 px-2 text-muted-foreground";

/** What both Session context surfaces need to show and change where the Session runs. */
type WorkerControlProps = {
  workspaceId: string | undefined;
  isOwner: boolean;
  canManage: boolean;
  isSaving?: boolean;
  selection: ChatWorkerSelection | null;
  /** Tools a newly picked Worker starts with (the workspace's Worker tool defaults). */
  defaultWorkerTools: ChatWorkerTool[];
  /** The Session's agent; Radium's built-in agent when omitted. */
  agent?: SessionAgent;
  onSelectionChange: (selection: ChatWorkerSelectionInput | null) => void;
  /** Only a draft changes its agent; a saved Session keeps its harness. */
  onAgentChange?: (agent: SessionAgent) => void;
};

/**
 * The New session's context, centered under its Composer as one `text-xs` line:
 * `Project · Worker (Agent)` and then `/ branch`. The Project (with its tile) shows once one is
 * set; the Agent shows only for ACP agents; no Worker reads `No Worker`.
 *
 * Worker configuration is owner-only (`workers.list` and `chats.setWorker` refuse members), so the
 * Worker list is never queried for members and their Worker part is a plain label. Owners who may
 * manage the draft open the `RunTargetPicker` for Project, Worker, and Agent. Projects are not
 * owner-only: anyone else who may manage the draft gets a separate `ProjectPicker` chip.
 *
 * Once the Session has a message, this line goes away and `SessionWorkerControl` (Panel corner)
 * shows the Worker; the Project then only shows in the Tab icon and Home.
 */
export function SessionContext({
  projects,
  project,
  onProjectChange,
  ...workerProps
}: WorkerControlProps & {
  /** Projects of the Session's workspace; `undefined` while loading. */
  projects: SessionProject[] | undefined;
  project: SessionProject | null;
  onProjectChange: (project: SessionProject | null) => void;
}) {
  const { workspaceId, isOwner, canManage, isSaving } = workerProps;
  const worker = useSessionWorker(workerProps);

  const projectLabel = project ? (
    <>
      <SessionProjectTile project={project} />
      <span className="truncate">{project.name}</span>
    </>
  ) : null;
  const separator = (
    <span aria-hidden="true" className="shrink-0 text-subtle-foreground">
      ·
    </span>
  );

  let target: ReactNode;
  if (isOwner && canManage && worker.workers !== undefined && !worker.workersError) {
    const runLabel = `Run on ${worker.name} with ${worker.agent.name}`;
    target = (
      <RunTargetPicker
        side="top"
        trigger={
          <>
            {projectLabel ? (
              <>
                {projectLabel}
                {separator}
              </>
            ) : null}
            {worker.label}
          </>
        }
        triggerLabel={project ? `${project.name}: ${runLabel}` : runLabel}
        projectChoice={{ workspaceId, projects, project, onProjectChange }}
        workers={worker.workers}
        selection={workerProps.selection}
        defaultWorkerTools={workerProps.defaultWorkerTools}
        agent={worker.agent}
        agents={worker.agents}
        agentRows={worker.agentRows}
        disabled={isSaving}
        onSelectionChange={workerProps.onSelectionChange}
        onAgentChange={workerProps.onAgentChange}
      />
    );
  } else {
    let projectPart: ReactNode = null;
    if (canManage) {
      projectPart = (
        <ProjectPicker
          workspaceId={workspaceId}
          projects={projects}
          project={project}
          disabled={isSaving}
          onProjectChange={onProjectChange}
        />
      );
    } else if (projectLabel) {
      projectPart = <span className={plainLabelClassName}>{projectLabel}</span>;
    }

    target = (
      <>
        {projectPart}
        {projectPart ? separator : null}
        <WorkerLabel isOwner={isOwner} canManage={canManage} worker={worker} />
      </>
    );
  }

  return (
    <div className="flex w-full min-w-0 items-center justify-center gap-0.5 px-1 text-xs">
      {target}
      {/* The branch comes from the Worker checkout of the Session's Project once Branches exist;
          until then there is none, so the chip stays hidden. */}
      <SessionBranch branch={undefined} isFixed={false} />
    </div>
  );
}

/**
 * Where a started Session runs, in the Panel's top-right corner. Owners who may manage the chat
 * open the `RunTargetPicker` for the Worker; the Agent is shown but no longer changes, since a
 * Session keeps its harness and only switches models. Members, who cannot configure Workers, see a
 * plain label. An ACP Session passes `workerName` and its agent instead: its agent process lives
 * on its Worker, so the label never changes.
 */
export function SessionWorkerControl(
  props:
    | WorkerControlProps
    | {
        workerName: string;
        agent: Pick<SessionAgent, "name" | "protocol">;
      },
) {
  if ("workerName" in props) {
    return (
      <span className={cn(plainLabelClassName, "text-xs")}>
        <WorkerTargetLabel name={props.workerName} agent={props.agent} />
      </span>
    );
  }
  return <ConfigurableSessionWorkerControl {...props} />;
}

function ConfigurableSessionWorkerControl(workerProps: WorkerControlProps) {
  const { isOwner, canManage, isSaving } = workerProps;
  const worker = useSessionWorker(workerProps);

  if (isOwner && canManage && worker.workers !== undefined && !worker.workersError) {
    return (
      <RunTargetPicker
        side="bottom"
        trigger={worker.label}
        triggerLabel={`Run on ${worker.name} with ${worker.agent.name}`}
        workers={worker.workers}
        selection={workerProps.selection}
        defaultWorkerTools={workerProps.defaultWorkerTools}
        agent={worker.agent}
        disabled={isSaving}
        onSelectionChange={workerProps.onSelectionChange}
      />
    );
  }

  return <WorkerLabel isOwner={isOwner} canManage={canManage} worker={worker} />;
}

type SessionWorkerLabelState = { label: ReactNode; workersError: unknown };

/** The Worker part as plain text: for members, or while the Worker list loads or fails. */
function WorkerLabel({
  isOwner,
  canManage,
  worker,
}: {
  isOwner: boolean;
  canManage: boolean;
  worker: SessionWorkerLabelState;
}) {
  let label: ReactNode = worker.label;
  if (isOwner && canManage && worker.workersError) {
    label = "Workers unavailable";
  } else if (isOwner && canManage) {
    label = "Workers…";
  }

  return (
    <span
      className={cn(plainLabelClassName, "text-xs")}
      title={isOwner ? undefined : "Only workspace owners configure Workers"}
    >
      {label}
    </span>
  );
}

/**
 * The selected Worker and its definition-backed harness; changing Workers keeps the agent. The
 * Worker list is read only for owners, and the agent catalogs only for a draft that can change
 * its agent.
 */
function useSessionWorker({
  workspaceId,
  isOwner,
  selection,
  agent = builtInAgent,
  onAgentChange,
}: WorkerControlProps) {
  const trpc = useTRPC();
  const ownerInput = { workspace: workspaceId ?? "" };
  const { data: workers, error: workersError } = useQuery(
    trpc.workers.list.queryOptions(ownerInput, {
      enabled: workspaceId !== undefined && isOwner,
      refetchInterval: WORKER_HEARTBEAT_INTERVAL_MS,
    }),
  );
  const catalogs = workspaceId !== undefined && isOwner && onAgentChange !== undefined;
  const { data: agentRows } = useQuery(
    trpc.acp.agents.queryOptions(ownerInput, { enabled: catalogs }),
  );
  const { data: definitions } = useQuery(
    trpc.acp.definitions.queryOptions(ownerInput, { enabled: catalogs }),
  );
  const agents = workspaceAgents(definitions, selection?.workerId, agentRows);
  const now = useWorkerPresenceClock();
  const selected = workers?.find(
    (candidate) => candidate.workerId === selection?.workerId && candidate.status === "active",
  );

  // A selection without `workerId` only carries Worker tools chosen before a Worker.
  const hasWorker = Boolean(selection?.workerId);
  let name = "No Worker";
  if (selected) {
    name = selected.name;
  } else if (hasWorker && !isOwner) {
    // Members cannot list Workers, so the name of the owner's choice is not available to them.
    name = "Worker configured";
  } else if (hasWorker && workers !== undefined) {
    name = "Worker unavailable";
  } else if (hasWorker) {
    name = "Worker";
  }

  const availability = agentAvailability(agent, selected, now, agentRows);
  const label = (
    <>
      <WorkerTargetLabel name={name} agent={agent} />
      {agent.protocol === "acp" && availability !== "ready" ? (
        <span className="shrink-0 text-subtle-foreground">· Unavailable</span>
      ) : null}
    </>
  );

  return { workers, agents, agentRows, agent, workersError, name, label };
}

/** `Worker (Agent)` as text only; agent artwork stays inside the Run target picker. */
function WorkerTargetLabel({
  name,
  agent,
}: {
  name: string;
  agent: Pick<SessionAgent, "name" | "protocol">;
}) {
  return (
    <>
      <span className="truncate">{name}</span>
      {agent.protocol === "acp" ? (
        <span className="shrink-0 text-subtle-foreground">({agent.name})</span>
      ) : null}
    </>
  );
}
