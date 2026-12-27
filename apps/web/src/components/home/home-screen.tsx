import { Component, useEffect, useMemo, useState, type ReactNode } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link, useMatch, useNavigate } from "@tanstack/react-router";
import {
  FolderMinusIcon,
  FolderPlusIcon,
  LockKeyholeIcon,
  MessageSquareDashedIcon,
  MessageSquareTextIcon,
  LayoutDashboardIcon,
  MessagesSquareIcon,
  RotateCcwIcon,
  SquarePenIcon,
  TerminalIcon,
} from "lucide-react";
import { toast } from "sonner";

import type { ProjectSummary as ProjectRow } from "contracts/projects/project";
import { isWorkerOnline, WORKER_HEARTBEAT_INTERVAL_MS } from "contracts/worker/presence";
import { AgentStatus } from "@/components/agentic/agent-status";
import { ProjectActionsMenu } from "@/components/projects/project-actions-menu";
import { ProjectDialog } from "@/components/projects/project-dialog";
import { ProjectUsageButton } from "@/components/projects/project-usage";
import { ProjectGlyph, type ProjectSummary } from "@/components/projects/project-glyph";
import { AcpAgentIcon } from "@/components/session/acp/agent-icon";
import {
  SideColumnItem,
  SideColumnLayout,
  SideColumnSearch,
  SideColumnSection,
} from "@/components/harness/side-column";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useWorkspace } from "@/components/workspaces/workspace-provider";
import { useWorkerPresenceClock } from "@/components/workspaces/worker-presence";
import { newTabId } from "@/components/window/window-tabs";
import { useFrontendLogger } from "@/lib/logging";
import { useDecryptedNames } from "@/lib/crypto/use-decrypted-names";
import type { RouterOutputs } from "@/lib/trpc";
import { useTRPC } from "@/lib/use-trpc";
import { SessionActionsMenu } from "./session-actions-menu";
import { DashboardSessions } from "./dashboard-sessions";
import { PlaygroundSessions } from "./playground-sessions";
import {
  AgentSessions,
  agentSessionKey,
  reportSyncError,
  useAgentSessionTitles,
  useOpenAgentSession,
  useSyncAgentSessions,
  type IndexedAgentSession,
} from "./agent-sessions";
import { HOME_PAGE_SIZE, useMergedPages, type PagedSource, type PageStatus } from "./merged-pages";
import { formatRelativeTime, groupByRecency } from "./recency";
import { useKeyStatus } from "@/lib/crypto/use-key-status";
import { openRowSeed } from "@/lib/crypto/chat-keys";
import { openTitle } from "@/lib/crypto/chat-content";

/** A Home chat row with its title and emoji once opened on this device. */
type HomeSession = RouterOutputs["chats"]["listPinned"][number] & {
  title?: string;
  emoji?: string;
};

type AgentDefinition = RouterOutputs["acp"]["definitions"][number];
type Worker = RouterOutputs["workers"]["list"][number];
type RowAgent = Pick<AgentDefinition, "name" | "icon">;

/**
 * A Home Row: a Radium session, or (for the owner) an agent session that Radium has not opened
 * yet, such as one started in Zed or the agent's own CLI.
 */
type HomeRow =
  | { kind: "chat"; id: string; title: string; at: number; session: HomeSession }
  | {
      kind: "agent";
      id: string;
      title: string;
      untitled: boolean;
      at: number;
      row: IndexedAgentSession;
      agent: RowAgent;
    };

const minute = 60_000;

/**
 * A Home session filter, remembered with the workspace it was picked in. `project: null` is the
 * `No project` filter (sessions outside every Project).
 */
type ProjectSelection = { workspace: string; project: string | null };

const NO_PROJECTS: ProjectRow[] = [];

/** The Playground or one agent's sessions, for the owner, remembered like a Project filter. */
type OwnerSelection =
  | { workspace: string; kind: "playground" }
  | { workspace: string; kind: "agent"; agentId: string };

const ALL_SESSIONS = { project: null, owner: null };

/**
 * Home (`docs/Interface_Design.md` §5.1): a side column with `New session`, a small search, and
 * the workspace's Projects, plus its sessions grouped by recency as plain Rows on the Panel.
 * Selecting a Project, or `No project`, filters the list (selecting it again, or `All sessions`,
 * clears the filter); for the owner every list also holds the agent sessions not yet opened in
 * Radium, and the Agents section lists each agent's sessions. Opening a Row navigates to its
 * session, which focuses or appends its Tab.
 */
export function HomeScreen() {
  const navigate = useNavigate();
  const { workspace, workspaceId, isLoading: isWorkspaceLoading } = useWorkspace();
  const trpc = useTRPC();
  const [query, setQuery] = useState("");
  const [projectSelection, setProjectSelection] = useState<ProjectSelection | null>(null);
  const [ownerSelection, setOwnerSelection] = useState<OwnerSelection | null>(null);
  const [isCreateProjectOpen, setIsCreateProjectOpen] = useState(false);
  const now = useMinuteClock();
  const presenceNow = useWorkerPresenceClock();
  const isOwner = workspace?.role === "owner";
  const logEvent = useFrontendLogger();
  const ownerInput = { workspace: workspaceId ?? "" };
  const ownerOnly = { enabled: isOwner && workspaceId !== undefined };
  const { data: workers } = useQuery(
    trpc.workers.list.queryOptions(ownerInput, {
      ...ownerOnly,
      refetchInterval: WORKER_HEARTBEAT_INTERVAL_MS,
    }),
  );
  const { data: definitions } = useQuery(trpc.acp.definitions.queryOptions(ownerInput, ownerOnly));
  const { data: agentRows } = useQuery(trpc.acp.agents.queryOptions(ownerInput, ownerOnly));
  const activeWorkers = (workers ?? []).filter((worker) => worker.status === "active");
  const activeWorkerIds = new Set(activeWorkers.map((worker) => worker.workerId));
  const agents = (definitions ?? []).filter(
    (definition) =>
      definition.enabled &&
      agentRows?.some(
        (row) =>
          row.agentId === definition.agentId &&
          row.capabilities.list &&
          activeWorkerIds.has(row.workerId),
      ),
  );
  const showDashboards = useMatch({ from: "/_home/dashboards", shouldThrow: false }) !== undefined;
  const ownerFilter =
    !showDashboards && ownerSelection?.workspace === workspaceId ? ownerSelection : null;
  const showPlayground = isOwner && ownerFilter?.kind === "playground";
  const selectedAgent =
    ownerFilter?.kind === "agent"
      ? agents.find((agent) => agent.agentId === ownerFilter.agentId)
      : undefined;

  const { data: projectsData, error: projectsError } = useQuery(
    trpc.projects.list.queryOptions(
      { workspace: workspaceId ?? "" },
      { enabled: workspaceId !== undefined },
    ),
  );
  const projects = useDecryptedNames(projectsData ?? NO_PROJECTS, "projects", workspaceId);
  // A selection made in another workspace, or of a Project deleted since, shows all sessions.
  const isSelectionCurrent =
    !showDashboards && projectSelection !== null && projectSelection.workspace === workspaceId;
  const isNoProjectSelected = isSelectionCurrent && projectSelection.project === null;
  let selectedProject: ProjectSummary | undefined;
  if (isSelectionCurrent) {
    selectedProject = projects.find((project) => project.id === projectSelection.project);
  }
  // `undefined` lists every session; `null` lists sessions without a Project.
  let projectFilter: string | null | undefined = selectedProject?.id;
  if (isNoProjectSelected) projectFilter = null;

  const filterKey = `${workspaceId}:${String(projectFilter)}`;

  // Refreshes the agents' session indexes whenever the owner looks at a session list, as opening
  // an agent under Agents does; the server skips offline Workers and anything synced in the last
  // minute. Each Worker that reports the agent gets its own signed sync.
  const syncAgentSessions = useSyncAgentSessions();
  const syncTargets = JSON.stringify(
    isOwner && !selectedAgent && !showPlayground && !showDashboards
      ? agents.map((agent) => [
          agent.agentId,
          (agentRows ?? [])
            .filter((row) => row.agentId === agent.agentId && activeWorkerIds.has(row.workerId))
            .map((row) => row.workerId),
        ])
      : [],
  );
  useEffect(() => {
    if (!workspaceId) return;
    for (const [agentId, workerIds] of JSON.parse(syncTargets) as [string, string[]][]) {
      void syncAgentSessions(workspaceId, agentId, workerIds).catch(reportSyncError);
    }
  }, [filterKey, syncAgentSessions, syncTargets, workspaceId]);
  const workspaceName = workspace?.name ?? "workspace";

  /** Starts a draft Tab; with `project`, the Session screen seeds the draft's Project from it. */
  function openNewSession(project?: string) {
    void navigate({ to: "/chat", search: { draft: newTabId(), project } });
  }

  /** Shows one filter's sessions; picking one leaves the Dashboards section, which has its own URL. */
  function select(next: { project: ProjectSelection | null; owner: OwnerSelection | null }) {
    setProjectSelection(next.project);
    setOwnerSelection(next.owner);
    if (showDashboards) void navigate({ to: "/" });
  }

  /** Selects a Project (or `null`, No project); selecting the current filter again clears it. */
  function toggleProject(project: string | null) {
    const isCurrent = projectFilter !== undefined && projectFilter === project;
    select({
      project: !workspaceId || isCurrent ? null : { workspace: workspaceId, project },
      owner: null,
    });
  }

  let empty;
  if (selectedProject) {
    empty = (
      <Empty className="border-0">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <MessageSquareDashedIcon />
          </EmptyMedia>
          <EmptyTitle>No sessions in {selectedProject.name}</EmptyTitle>
          <EmptyDescription>Start one here, or move a session in from its … menu.</EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  } else if (isNoProjectSelected) {
    empty = (
      <Empty className="border-0">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <MessageSquareDashedIcon />
          </EmptyMedia>
          <EmptyTitle>Every session is in a project</EmptyTitle>
          <EmptyDescription>Sessions without a project appear here.</EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  } else {
    empty = (
      <Empty className="border-0">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <MessageSquareDashedIcon />
          </EmptyMedia>
          <EmptyTitle>No sessions yet</EmptyTitle>
          <EmptyDescription>Sessions in {workspaceName} appear here.</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button size="sm" onClick={() => openNewSession()}>
            <SquarePenIcon data-icon="inline-start" />
            New session
          </Button>
        </EmptyContent>
      </Empty>
    );
  }

  let content;
  if (isWorkspaceLoading || !workspaceId) {
    content = <SessionListSkeleton />;
  } else if (showDashboards) {
    content = (
      <DashboardSessions
        workspace={workspaceId}
        query={query}
        now={now}
        onNewSession={() => openNewSession()}
      />
    );
  } else if (showPlayground) {
    content = <PlaygroundSessions workspace={workspaceId} query={query} now={now} />;
  } else {
    // Keyed by filter: a new filter starts over at one page.
    content = (
      <SessionListBoundary
        key={filterKey}
        onError={(error) =>
          logEvent({
            level: "error",
            event: "home.session_list.failed",
            message: sessionListError(error).slice(0, 512),
          })
        }
      >
        <SessionList
          workspaceId={workspaceId}
          projectFilter={projectFilter}
          isOwner={isOwner}
          query={query}
          now={now}
          presenceNow={presenceNow}
          projects={projects}
          definitions={definitions}
          workers={workers}
          empty={empty}
        />
      </SessionListBoundary>
    );
  }

  let projectList;
  if (projectsError) {
    projectList = <p className="px-3 text-sm text-muted-foreground">Projects unavailable</p>;
  } else if (projectsData !== undefined && projects.length === 0) {
    projectList = (
      <>
        {isOwner ? (
          <SideColumnItem
            isActive={!selectedAgent && !showPlayground && !showDashboards}
            onClick={() => select(ALL_SESSIONS)}
          >
            <MessagesSquareIcon />
            All sessions
          </SideColumnItem>
        ) : null}
        <p className="px-3 text-sm text-muted-foreground">No projects yet</p>
      </>
    );
  } else if (projects.length > 0) {
    projectList = (
      <>
        <SideColumnItem
          isActive={
            projectFilter === undefined && !selectedAgent && !showPlayground && !showDashboards
          }
          onClick={() => select(ALL_SESSIONS)}
        >
          <MessagesSquareIcon />
          All sessions
        </SideColumnItem>
        <SideColumnItem isActive={isNoProjectSelected} onClick={() => toggleProject(null)}>
          <FolderMinusIcon />
          No project
        </SideColumnItem>
        {projects.map((project) => (
          <SideColumnItem
            key={project.id}
            isActive={project.id === selectedProject?.id}
            title={project.name}
            onClick={() => toggleProject(project.id)}
          >
            <ProjectGlyph project={project} />
            <span className="truncate">{project.name}</span>
          </SideColumnItem>
        ))}
      </>
    );
  }

  return (
    <SideColumnLayout
      side={
        <>
          <div className="flex flex-col gap-2">
            <SideColumnItem onClick={() => openNewSession()}>
              <SquarePenIcon />
              New session
            </SideColumnItem>
            {isOwner && workspaceId && (
              <SideColumnItem
                isActive={showPlayground}
                onClick={() =>
                  select({
                    project: null,
                    owner: showPlayground ? null : { workspace: workspaceId, kind: "playground" },
                  })
                }
              >
                <TerminalIcon />
                Playground
              </SideColumnItem>
            )}
            <SideColumnItem
              isActive={showDashboards}
              onClick={() => {
                if (showDashboards) return select(ALL_SESSIONS);
                setProjectSelection(null);
                setOwnerSelection(null);
                void navigate({ to: "/dashboards" });
              }}
            >
              <LayoutDashboardIcon />
              Dashboards
            </SideColumnItem>
            <SideColumnSearch
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={`Search ${workspaceName}`}
              aria-label={`Search sessions in ${workspaceName}`}
            />
          </div>

          <SideColumnSection
            title="Projects"
            action={
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label="New project"
                    disabled={!workspaceId}
                    onClick={() => setIsCreateProjectOpen(true)}
                  >
                    <FolderPlusIcon />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>New project</TooltipContent>
              </Tooltip>
            }
          >
            {projectList}
          </SideColumnSection>
          {isOwner && agents.length > 0 ? (
            <SideColumnSection title="Agents">
              {agents.map((agent) => (
                <SideColumnItem
                  key={agent.agentId}
                  isActive={selectedAgent?.agentId === agent.agentId}
                  title={agent.name}
                  onClick={() =>
                    select({
                      project: null,
                      owner:
                        selectedAgent?.agentId === agent.agentId || !workspaceId
                          ? null
                          : { workspace: workspaceId, kind: "agent", agentId: agent.agentId },
                    })
                  }
                >
                  <AcpAgentIcon icon={agent.icon} name={agent.name} className="size-4" />
                  <span className="truncate">{agent.name}</span>
                </SideColumnItem>
              ))}
            </SideColumnSection>
          ) : null}
          {workspaceId ? (
            <ProjectDialog
              open={isCreateProjectOpen}
              onOpenChange={setIsCreateProjectOpen}
              workspaceId={workspaceId}
              onCreated={(project) =>
                select({ project: { workspace: workspaceId, project }, owner: null })
              }
            />
          ) : null}
        </>
      }
      contentClassName="gap-6"
    >
      {selectedProject && workspaceId ? (
        <header className="flex h-10 items-center gap-2.5 pr-1.5 pl-3">
          <ProjectGlyph project={selectedProject} />
          <h1
            className="min-w-0 flex-1 truncate text-base font-medium"
            title={selectedProject.name}
          >
            {selectedProject.name}
          </h1>
          {isOwner ? (
            <ProjectUsageButton workspaceId={workspaceId} project={selectedProject.id} />
          ) : null}
          <Button variant="ghost" size="sm" onClick={() => openNewSession(selectedProject.id)}>
            <SquarePenIcon data-icon="inline-start" />
            New session
          </Button>
          {selectedProject.canManage ? (
            <ProjectActionsMenu project={selectedProject} workspaceId={workspaceId} />
          ) : null}
        </header>
      ) : null}
      {isNoProjectSelected ? (
        <header className="flex h-10 items-center gap-2.5 pr-1.5 pl-3">
          <FolderMinusIcon className="size-4 shrink-0 text-muted-foreground" />
          <h1 className="min-w-0 flex-1 truncate text-base font-medium">No project</h1>
          {isOwner && workspaceId ? (
            <ProjectUsageButton workspaceId={workspaceId} project="none" />
          ) : null}
          <Button variant="ghost" size="sm" onClick={() => openNewSession()}>
            <SquarePenIcon data-icon="inline-start" />
            New session
          </Button>
          {/* Keeps the New session button where it sits in a Project header with a … menu. */}
          <span aria-hidden="true" className="size-8 shrink-0" />
        </header>
      ) : null}
      {selectedAgent && workspaceId ? (
        <AgentSessions
          key={`${workspaceId}:${selectedAgent.agentId}`}
          workspace={workspaceId}
          agent={selectedAgent}
          reports={(agentRows ?? []).filter(
            (row) => row.agentId === selectedAgent.agentId && activeWorkerIds.has(row.workerId),
          )}
          workers={activeWorkers}
          workersLoaded={workers !== undefined}
          projects={projects}
          query={query}
          now={now}
          presenceNow={presenceNow}
        />
      ) : (
        content
      )}
    </SideColumnLayout>
  );
}

/** A failed list query (the workspace or Project became unavailable) shows a notice, not a crash. */
class SessionListBoundary extends Component<
  { children: ReactNode; onError: (error: Error) => void },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: unknown) {
    console.error(error);
    this.props.onError(error instanceof Error ? error : new Error(String(error)));
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <Alert>
        <AlertTitle>Sessions unavailable</AlertTitle>
        <AlertDescription>{sessionListError(error)}</AlertDescription>
        <AlertAction>
          <Button variant="outline" size="sm" onClick={() => this.setState({ error: null })}>
            <RotateCcwIcon data-icon="inline-start" />
            Try again
          </Button>
        </AlertAction>
      </Alert>
    );
  }
}

/** The first line of a list query's failure. */
function sessionListError(error: Error): string {
  return error.message.split("\n")[0]?.trim() || "The session list could not load.";
}

/**
 * One filter's session list: pinned sessions, then the Radium sessions and (for the owner) the
 * unopened agent sessions merged by recency, `HOME_PAGE_SIZE` rows at a time (keyset pages of
 * `chats.list` and `acp.unopenedSessions`). Titles are opened on this device. Loaded pages stay
 * cached for five minutes, so returning Home reuses them.
 */
function SessionList({
  workspaceId,
  projectFilter,
  isOwner,
  query,
  now,
  presenceNow,
  projects,
  definitions,
  workers,
  empty,
}: {
  workspaceId: string;
  /** `undefined` lists every session; `null` lists sessions without a Project. */
  projectFilter: string | null | undefined;
  isOwner: boolean;
  query: string;
  now: number;
  presenceNow: number;
  projects: ProjectSummary[];
  definitions: AgentDefinition[] | undefined;
  workers: Worker[] | undefined;
  empty: ReactNode;
}) {
  const trpc = useTRPC();
  const filter = { workspace: workspaceId, project: projectFilter };
  const { data: pinned, error: pinnedError } = useQuery({
    ...trpc.chats.listPinned.queryOptions(filter),
    gcTime: 5 * minute,
  });
  const chats = useInfiniteQuery({
    ...trpc.chats.list.infiniteQueryOptions(
      { ...filter, limit: HOME_PAGE_SIZE },
      { getNextPageParam: (page) => page.continueCursor },
    ),
    gcTime: 5 * minute,
  });
  const pages = useMemo(() => chats.data?.pages.flatMap((page) => page.page) ?? [], [chats.data]);
  const agentSessions = useInfiniteQuery({
    ...trpc.acp.unopenedSessions.infiniteQueryOptions(
      { ...filter, limit: HOME_PAGE_SIZE },
      { getNextPageParam: (page) => page.continueCursor, enabled: isOwner },
    ),
    gcTime: 5 * minute,
  });
  const agentPages = useMemo(
    () => agentSessions.data?.pages.flatMap((page) => page.page) ?? [],
    [agentSessions.data],
  );
  const { pending: openingAgentSessions, openRow: openAgentSession } = useOpenAgentSession();
  const agentSessionTitle = useAgentSessionTitles(workspaceId, agentPages);
  const keyStatus = useKeyStatus();
  const [openedTitles, setOpenedTitles] = useState<
    Record<string, { box: string; title: string; emoji?: string }>
  >({});
  const titleRows = useMemo(() => [...(pinned ?? []), ...pages], [pinned, pages]);
  useEffect(() => {
    if (keyStatus.state !== "unlocked") {
      setOpenedTitles((current) => (Object.keys(current).length ? {} : current));
      return;
    }
    let cancelled = false;
    void Promise.all(
      titleRows.map(async (session) => {
        const sealed = session.sealedTitle;
        if (!sealed || !session.wrap || openedTitles[session.id]?.box === sealed.box) {
          return undefined;
        }
        try {
          const seed = await openRowSeed({
            chatId: session.id,
            workspaceId,
            e2eeId: session.e2eeId,
            wrap: session.wrap,
          });
          const title = await openTitle(sealed, { workspaceId, e2eeId: session.e2eeId, seed });
          return [session.id, { ...title, box: sealed.box }] as const;
        } catch {
          return [session.id, { title: "Unable to decrypt", box: sealed.box }] as const;
        }
      }),
    ).then((opened) => {
      if (cancelled) {
        return;
      }
      const changed = opened.filter((entry) => entry !== undefined);
      if (changed.length) {
        setOpenedTitles((current) => ({ ...current, ...Object.fromEntries(changed) }));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [titleRows, workspaceId, keyStatus, openedTitles]);
  const displaySession = (session: HomeSession): HomeSession => {
    if (keyStatus.state !== "unlocked") return { ...session, title: "Locked" };
    const opened = openedTitles[session.id];
    return opened && opened.box === session.sealedTitle?.box
      ? { ...session, title: opened.title, emoji: opened.emoji }
      : session;
  };

  const definitionsById = new Map((definitions ?? []).map((agent) => [agent.agentId, agent]));
  const sources: PagedSource<HomeRow>[] = [
    {
      items: pages.map((session) => chatRow(displaySession(session))),
      status: pageStatus(chats),
      loadMore: () => void chats.fetchNextPage(),
    },
    isOwner
      ? {
          items: agentPages.map((row) => {
            const title = agentSessionTitle(row);
            return {
              kind: "agent" as const,
              id: agentSessionKey(row),
              title: title ?? "Untitled session",
              untitled: title === undefined,
              at: row.updatedAt,
              row,
              agent: definitionsById.get(row.agentId) ?? { name: row.agentId },
            };
          }),
          status: pageStatus(agentSessions),
          loadMore: () => void agentSessions.fetchNextPage(),
        }
      : { items: [], status: "Exhausted", loadMore: () => {} },
  ];
  const merged = useMergedPages(sources, (row) => row.at);
  if (pinnedError) throw pinnedError;
  if (chats.error) throw chats.error;
  if (agentSessions.error) throw agentSessions.error;

  // Agent rows wait for the agent catalog so their icons do not pop in.
  if (merged.loading || pinned === undefined || (isOwner && definitions === undefined)) {
    return <SessionListSkeleton />;
  }
  const rows = [...pinned.map((session) => chatRow(displaySession(session))), ...merged.items];
  if (rows.length === 0 && !merged.hasMore) return empty;

  const normalizedQuery = query.trim().toLowerCase();
  const groups = groupByRecency(
    rows.filter((row) => row.title.toLowerCase().includes(normalizedQuery)),
    now,
    (row) => row.at,
    (row) => row.kind === "chat" && row.session.pinnedAt !== null,
  );
  const projectsById = new Map(projects.map((project) => [project.id, project]));

  return (
    <>
      {groups.length === 0 && rows.length > 0 ? (
        <p className="px-3 text-sm text-muted-foreground">No loaded sessions match “{query}”.</p>
      ) : null}
      {groups.map((group) => (
        <div key={group.label} className="flex flex-col gap-1">
          <h2 className="flex h-8 items-center px-3 text-sm font-normal text-subtle-foreground">
            {group.label}
          </h2>
          {/* Rows sit directly on the Panel; only the hovered or menu-open Row gets a surface. */}
          <ul className="flex flex-col">
            {group.sessions.map((row) =>
              row.kind === "chat" ? (
                <SessionRow
                  key={row.id}
                  session={row.session}
                  workspaceId={workspaceId}
                  project={row.session.project ? projectsById.get(row.session.project) : undefined}
                  projects={projects}
                  now={now}
                  offline={
                    isOwner &&
                    row.session.agent !== null &&
                    isWorkerOffline(workers, row.session.agent.workerId, presenceNow)
                  }
                />
              ) : (
                <AgentSessionRow
                  key={row.id}
                  title={row.title}
                  untitled={row.untitled}
                  updatedAt={row.at}
                  agent={row.agent}
                  project={row.row.project ? projectsById.get(row.row.project) : undefined}
                  now={now}
                  offline={isWorkerOffline(workers, row.row.workerId, presenceNow)}
                  opening={openingAgentSessions.has(row.id)}
                  onOpen={() => void openAgentSession(workspaceId, row.row)}
                />
              ),
            )}
          </ul>
        </div>
      ))}
      {merged.loadingMore ? (
        <Spinner className="self-center text-muted-foreground" />
      ) : merged.hasMore ? (
        <Button variant="outline" size="sm" className="self-center" onClick={merged.showMore}>
          Load more
        </Button>
      ) : null}
    </>
  );
}

/** A tRPC infinite query's progress as `useMergedPages` reads it. */
function pageStatus(query: {
  isPending: boolean;
  isFetchingNextPage: boolean;
  hasNextPage: boolean;
}): PageStatus {
  if (query.isPending) return "LoadingFirstPage";
  if (query.isFetchingNextPage) return "LoadingMore";
  return query.hasNextPage ? "CanLoadMore" : "Exhausted";
}

function chatRow(session: HomeSession): HomeRow {
  return {
    kind: "chat",
    id: session.id,
    title: sessionTitle(session),
    at: session.lastInteractionAt,
    session,
  };
}

function SessionRow({
  session,
  project,
  workspaceId,
  projects,
  now,
  offline,
}: {
  session: HomeSession;
  workspaceId: string;
  /** The session's Project, when it has one and it is in the list. */
  project: ProjectSummary | undefined;
  projects: ProjectSummary[];
  now: number;
  /** The Worker running the session's agent is offline (owner only). */
  offline: boolean;
}) {
  const title = sessionTitle(session);

  return (
    <li className="group/session relative flex h-10 items-center gap-2.5 rounded-xl pr-1.5 pl-3 text-sm transition-colors hover:bg-accent has-data-[state=open]:bg-accent">
      <SessionGlyph session={session} project={project} />
      {/* The overlay makes the whole Row open the session; the menu sits above it. */}
      <Link
        to="/chat/$chatId"
        params={{ chatId: session.id }}
        title={title}
        className="min-w-0 flex-1 truncate outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-3 focus-visible:after:ring-ring/30"
      >
        {session.title?.trim() ? title : <span className="text-muted-foreground">{title}</span>}
      </Link>
      <time
        dateTime={new Date(session.lastInteractionAt).toISOString()}
        title={new Date(session.lastInteractionAt).toLocaleString()}
        className="shrink-0 text-xs text-subtle-foreground tabular-nums"
      >
        {formatRelativeTime(session.lastInteractionAt, now)}
      </time>
      {session.agent ? (
        <span
          className="max-w-32 truncate text-xs text-muted-foreground"
          title={session.agent.name}
        >
          {session.agent.name}
        </span>
      ) : null}
      {offline ? <span className="shrink-0 text-xs text-muted-foreground">Offline</span> : null}
      {session.canManage ? (
        <SessionActionsMenu
          session={{
            id: session.id,
            workspace: workspaceId,
            e2eeId: session.e2eeId,
            title: session.title,
            pinnedAt: session.pinnedAt,
            project: session.project,
            agent: session.agent,
          }}
          projects={projects}
        />
      ) : (
        // Keeps the time aligned with Rows that have a menu.
        <span aria-hidden="true" className="size-6 shrink-0" />
      )}
    </li>
  );
}

/**
 * An agent session Radium has not opened yet. It reads like a Session Row: the Project tile when
 * its directory is a Project folder (otherwise the agent's icon), the title, time and agent name;
 * opening it creates the bound session, then opens it.
 */
function AgentSessionRow({
  title,
  untitled,
  updatedAt,
  agent,
  project,
  now,
  offline,
  opening,
  onOpen,
}: {
  title: string;
  untitled: boolean;
  updatedAt: number;
  agent: RowAgent;
  project: ProjectSummary | undefined;
  now: number;
  offline: boolean;
  opening: boolean;
  onOpen: () => void;
}) {
  return (
    <li className="group/session relative flex h-10 items-center gap-2.5 rounded-xl pr-1.5 pl-3 text-sm transition-colors hover:bg-accent">
      {opening ? (
        <Spinner className="size-4 shrink-0 text-muted-foreground" />
      ) : project ? (
        <ProjectGlyph project={project} />
      ) : (
        <AcpAgentIcon icon={agent.icon} name={agent.name} className="size-4" />
      )}
      {/* The overlay makes the whole Row open the session, like a Session Row's link. */}
      <button
        type="button"
        onClick={onOpen}
        disabled={opening}
        title={title}
        className="min-w-0 flex-1 truncate text-left outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-3 focus-visible:after:ring-ring/30"
      >
        {untitled ? <span className="text-muted-foreground">{title}</span> : title}
      </button>
      <time
        dateTime={new Date(updatedAt).toISOString()}
        title={new Date(updatedAt).toLocaleString()}
        className="shrink-0 text-xs text-subtle-foreground tabular-nums"
      >
        {formatRelativeTime(updatedAt, now)}
      </time>
      <span className="max-w-32 truncate text-xs text-muted-foreground" title={agent.name}>
        {agent.name}
      </span>
      {offline ? <span className="shrink-0 text-xs text-muted-foreground">Offline</span> : null}
      {/* Keeps the time aligned with Rows that have a menu. */}
      <span aria-hidden="true" className="size-6 shrink-0" />
    </li>
  );
}

/** Owner-only presence: unknown Workers count as offline once the Worker list has loaded. */
function isWorkerOffline(workers: readonly Worker[] | undefined, workerId: string, now: number) {
  if (!workers || now === 0) return false;
  const worker = workers.find((item) => item.workerId === workerId);
  return !worker || worker.status !== "active" || !isWorkerOnline(worker.lastSeenAt, now);
}

/**
 * Leading visual of a Row: a streaming session shows its RunState, a session in a Project shows
 * the Project tile, and otherwise the generated chat emoji (or a plain session icon).
 */
function SessionGlyph({
  session,
  project,
}: {
  session: HomeSession;
  project: ProjectSummary | undefined;
}) {
  const keyStatus = useKeyStatus();
  if (keyStatus.state !== "unlocked") {
    return (
      <LockKeyholeIcon className="size-4 shrink-0 text-muted-foreground" aria-label="Locked" />
    );
  }
  if (session.activeStream) {
    return (
      <AgentStatus state="streaming" label="Generating" hideLabel className="w-4 justify-center" />
    );
  }

  if (project) {
    return <ProjectGlyph project={project} />;
  }

  if (session.emoji) {
    return (
      <span aria-hidden="true" className="flex size-4 shrink-0 items-center justify-center">
        {session.emoji}
      </span>
    );
  }

  return <MessageSquareTextIcon className="size-4 shrink-0 text-muted-foreground" />;
}

function SessionListSkeleton() {
  return (
    <div className="flex flex-col gap-1" aria-busy="true" aria-label="Loading sessions">
      <Skeleton className="mx-3 my-2 h-4 w-16" />
      {Array.from({ length: 5 }, (_, index) => (
        <div key={index} className="flex h-10 items-center gap-2.5 px-3">
          <Skeleton className="size-4 rounded-[3px]" />
          <Skeleton className="h-4 flex-1" />
          <Skeleton className="h-3 w-8" />
        </div>
      ))}
    </div>
  );
}

function sessionTitle(session: HomeSession) {
  const title = session.title?.trim();
  if (title) return title;
  return session.activeStream ? "Generating title…" : "Untitled session";
}

/** Current time, refreshed every minute so relative times stay true while Home is open. */
function useMinuteClock() {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const interval = window.setInterval(() => setNow(Date.now()), minute);
    return () => window.clearInterval(interval);
  }, []);

  return now;
}
