import { Component, useEffect, useMemo, useState, type ReactNode } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  FolderMinusIcon,
  FolderPlusIcon,
  LockKeyholeIcon,
  MessageSquareDashedIcon,
  MessageSquareTextIcon,
  MessagesSquareIcon,
  RotateCcwIcon,
  SquarePenIcon,
} from "lucide-react";
import { toast } from "sonner";

import type { Id } from "backend/convex/_generated/dataModel";
import type { ProjectSummary as ProjectRow } from "contracts/projects/project";
import { AgentStatus } from "@/components/agentic/agent-status";
import { ProjectActionsMenu } from "@/components/projects/project-actions-menu";
import { ProjectDialog } from "@/components/projects/project-dialog";
import { ProjectUsageButton } from "@/components/projects/project-usage";
import { ProjectGlyph, type ProjectSummary } from "@/components/projects/project-glyph";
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
import { newTabId } from "@/components/window/window-tabs";
import { useFrontendLogger } from "@/lib/logging";
import { useDecryptedNames } from "@/lib/crypto/use-decrypted-names";
import type { RouterOutputs } from "@/lib/trpc";
import { useTRPC } from "@/lib/use-trpc";
import { SessionActionsMenu } from "./session-actions-menu";
import { HOME_PAGE_SIZE, useMergedPages, type PagedSource } from "./merged-pages";
import { formatRelativeTime, groupByRecency } from "./recency";
import { useKeyStatus } from "@/lib/crypto/use-key-status";
import { openRowSeed } from "@/lib/crypto/chat-keys";
import { openTitle } from "@/lib/crypto/chat-content";

/** A Home chat row with its title and emoji once opened on this device. */
type HomeSession = RouterOutputs["chats"]["listPinned"][number] & {
  title?: string;
  emoji?: string;
};

/** A Home Row. Agent sessions not yet opened in Radium return with ACP (T9). */
type HomeRow = { id: string; title: string; at: number; session: HomeSession };

const minute = 60_000;

/**
 * A Home session filter, remembered with the workspace it was picked in. `project: null` is the
 * `No project` filter (sessions outside every Project).
 */
type ProjectSelection = { workspace: string; project: string | null };

const NO_PROJECTS: ProjectRow[] = [];

/**
 * Home (`docs/Interface_Design.md` §5.1): a side column with `New session`, a small search, and
 * the workspace's Projects, plus its sessions grouped by recency as plain Rows on the Panel.
 * Selecting a Project, or `No project`, filters the list (selecting it again, or `All sessions`,
 * clears the filter). Opening a Row navigates to its session, which focuses or appends its Tab.
 */
export function HomeScreen() {
  const navigate = useNavigate();
  const { workspace, workspaceId, isLoading: isWorkspaceLoading } = useWorkspace();
  const trpc = useTRPC();
  const [query, setQuery] = useState("");
  const [projectSelection, setProjectSelection] = useState<ProjectSelection | null>(null);
  const [isCreateProjectOpen, setIsCreateProjectOpen] = useState(false);
  const now = useMinuteClock();
  const isOwner = workspace?.role === "owner";
  const logEvent = useFrontendLogger();

  const { data: projectsData, error: projectsError } = useQuery(
    trpc.projects.list.queryOptions(
      { workspace: workspaceId ?? "" },
      { enabled: workspaceId !== undefined },
    ),
  );
  const projects = useDecryptedNames(projectsData ?? NO_PROJECTS, "projects", workspaceId);
  // A selection made in another workspace, or of a Project deleted since, shows all sessions.
  const isSelectionCurrent =
    projectSelection !== null && projectSelection.workspace === workspaceId;
  const isNoProjectSelected = isSelectionCurrent && projectSelection.project === null;
  let selectedProject: ProjectSummary | undefined;
  if (isSelectionCurrent) {
    selectedProject = projects.find((project) => project.id === projectSelection.project);
  }
  // `undefined` lists every session; `null` lists sessions without a Project.
  let projectFilter: string | null | undefined = selectedProject?.id;
  if (isNoProjectSelected) projectFilter = null;

  const filterKey = `${workspaceId}:${String(projectFilter)}`;
  const workspaceName = workspace?.name ?? "workspace";

  /** Starts a draft Tab; with `project`, the Session screen seeds the draft's Project from it. */
  function openNewSession(project?: string) {
    void navigate({ to: "/chat", search: { draft: newTabId(), project } });
  }

  /** Selects a Project (or `null`, No project); selecting the current filter again clears it. */
  function toggleProject(project: string | null) {
    if (!workspaceId || (projectFilter !== undefined && projectFilter === project)) {
      setProjectSelection(null);
      return;
    }
    setProjectSelection({ workspace: workspaceId, project });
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
          query={query}
          now={now}
          projects={projects}
          empty={empty}
        />
      </SessionListBoundary>
    );
  }

  let projectList;
  if (projectsError) {
    projectList = <p className="px-3 text-sm text-muted-foreground">Projects unavailable</p>;
  } else if (projectsData !== undefined && projects.length === 0) {
    projectList = <p className="px-3 text-sm text-muted-foreground">No projects yet</p>;
  } else if (projects.length > 0) {
    projectList = (
      <>
        <SideColumnItem
          isActive={projectFilter === undefined}
          onClick={() => setProjectSelection(null)}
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
          {workspaceId ? (
            <ProjectDialog
              open={isCreateProjectOpen}
              onOpenChange={setIsCreateProjectOpen}
              workspaceId={workspaceId}
              onCreated={(project) => setProjectSelection({ workspace: workspaceId, project })}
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
            <ProjectUsageButton
              workspaceId={workspaceId}
              project={selectedProject.id as Id<"projects">}
            />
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
      {content}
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
 * One filter's session list: pinned sessions, then the rest newest first, `HOME_PAGE_SIZE` rows at
 * a time (`chats.list` keyset pages). Titles are opened on this device through each row's wrap.
 * Loaded pages stay cached for five minutes, so returning Home reuses them.
 */
function SessionList({
  workspaceId,
  projectFilter,
  query,
  now,
  projects,
  empty,
}: {
  workspaceId: string;
  /** `undefined` lists every session; `null` lists sessions without a Project. */
  projectFilter: string | null | undefined;
  query: string;
  now: number;
  projects: ProjectSummary[];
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

  let status: PagedSource<HomeRow>["status"] = "Exhausted";
  if (chats.isPending) status = "LoadingFirstPage";
  else if (chats.isFetchingNextPage) status = "LoadingMore";
  else if (chats.hasNextPage) status = "CanLoadMore";
  const sources: PagedSource<HomeRow>[] = [
    {
      items: pages.map((session) => chatRow(displaySession(session))),
      status,
      loadMore: () => void chats.fetchNextPage(),
    },
  ];
  const merged = useMergedPages(sources, (row) => row.at);
  if (pinnedError) throw pinnedError;
  if (chats.error) throw chats.error;

  if (merged.loading || pinned === undefined) {
    return <SessionListSkeleton />;
  }
  const rows = [...pinned.map((session) => chatRow(displaySession(session))), ...merged.items];
  if (rows.length === 0 && !merged.hasMore) return empty;

  const normalizedQuery = query.trim().toLowerCase();
  const groups = groupByRecency(
    rows.filter((row) => row.title.toLowerCase().includes(normalizedQuery)),
    now,
    (row) => row.at,
    (row) => row.session.pinnedAt !== null,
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
            {group.sessions.map((row) => (
              <SessionRow
                key={row.id}
                session={row.session}
                workspaceId={workspaceId}
                project={row.session.project ? projectsById.get(row.session.project) : undefined}
                projects={projects}
                now={now}
              />
            ))}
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

function chatRow(session: HomeSession): HomeRow {
  return {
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
}: {
  session: HomeSession;
  workspaceId: string;
  /** The session's Project, when it has one and it is in the list. */
  project: ProjectSummary | undefined;
  projects: ProjectSummary[];
  now: number;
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
      {session.canManage ? (
        <SessionActionsMenu
          session={{
            id: session.id,
            workspace: workspaceId,
            e2eeId: session.e2eeId,
            title: session.title,
            pinnedAt: session.pinnedAt,
            project: session.project,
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
