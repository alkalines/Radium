import { useCallback, useEffect, useMemo, useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { FolderIcon, MessageSquareDashedIcon, RefreshCwIcon } from "lucide-react";
import { toast } from "sonner";

import { isWorkerOnline } from "contracts/worker/presence";
import { ProjectGlyph, type ProjectSummary } from "@/components/projects/project-glyph";
import { AcpAgentIcon } from "@/components/session/acp/agent-icon";
import {
  openAgentIndexTitle,
  publishAcpBinding,
  signAgentCommands,
  signImportProof,
} from "@/components/session/acp/acp-crypto";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { sealTitle } from "@/lib/crypto/chat-content";
import { createChatKeys, rememberChatSeed } from "@/lib/crypto/chat-keys";
import { KeysLockedError } from "@/lib/crypto/key-manager";
import { useKeyStatus } from "@/lib/crypto/use-key-status";
import type { RouterOutputs } from "@/lib/trpc";
import { useTRPC, useTRPCClient } from "@/lib/use-trpc";
import { formatRelativeTime, groupByRecency } from "./recency";

/** One agent session index row, as `acp.sessionIndex` and `acp.unopenedSessions` return it. */
export type IndexedAgentSession = RouterOutputs["acp"]["sessionIndex"]["page"][number];
type AgentDefinition = RouterOutputs["acp"]["definitions"][number];
type AgentReport = RouterOutputs["acp"]["agents"][number];
type Worker = RouterOutputs["workers"]["list"][number];

/** Searching keeps loading older pages until this many rows match (or the index is exhausted). */
const SEARCH_MIN_MATCHES = 10;
const INDEX_PAGE_SIZE = 30;

/** An index row's identity: its Worker, agent and agent session. */
export function agentSessionKey(row: IndexedAgentSession): string {
  return JSON.stringify([row.workerId, row.agentId, row.sessionId]);
}

function showError(error: unknown) {
  toast.error(error instanceof Error ? error.message : "Could not reach the agent's sessions.");
}

/**
 * Requests an index refresh for one agent: one owner-signed `sync_sessions` command per Worker that
 * reports the agent (Workers outside the roster are skipped). The server skips offline Workers and
 * anything synced in the last minute. Throws `KeysLockedError` while the identity is locked.
 */
export function useSyncAgentSessions() {
  const client = useTRPCClient();
  return useCallback(
    async (workspace: string, agentId: string, workers: readonly string[]) => {
      const signed = await signAgentCommands({
        workspaceId: workspace,
        workers,
        command: { kind: "sync_sessions", agentId },
      });
      if (signed.length > 0) await client.acp.syncSessions.mutate({ workspace, agentId, signed });
    },
    [client],
  );
}

/** Syncs failing only because the keys are locked stay quiet: Refresh reports them. */
export function reportSyncError(error: unknown) {
  if (!(error instanceof KeysLockedError)) showError(error);
}

/**
 * Titles of agent session index rows, sealed by the Worker to the workspace owner key: they open
 * here (owner only) and only while unlocked. The result maps a row to its text, or `undefined`
 * for an untitled session.
 */
export function useAgentSessionTitles(workspace: string, rows: readonly IndexedAgentSession[]) {
  const keyStatus = useKeyStatus();
  const unlocked = keyStatus.state === "unlocked";
  const [opened, setOpened] = useState<Record<string, { box: string; title: string }>>({});
  useEffect(() => {
    if (!unlocked) {
      setOpened((current) => (Object.keys(current).length ? {} : current));
      return;
    }
    const pending = rows.flatMap((row) =>
      row.sealedTitle && opened[agentSessionKey(row)]?.box !== row.sealedTitle.box
        ? [{ row, sealedTitle: row.sealedTitle }]
        : [],
    );
    if (pending.length === 0) return;
    let cancelled = false;
    void Promise.all(
      pending.map(async ({ row, sealedTitle }) => {
        let title = "";
        try {
          title = await openAgentIndexTitle({
            workspaceId: workspace,
            workerId: row.workerId,
            agentId: row.agentId,
            sessionId: row.sessionId,
            sealedTitle,
          });
        } catch {
          // Locked keys and unverifiable boxes read as an untitled session.
        }
        return [agentSessionKey(row), { box: sealedTitle.box, title }] as const;
      }),
    ).then((entries) => {
      if (!cancelled) setOpened((current) => ({ ...current, ...Object.fromEntries(entries) }));
    });
    return () => {
      cancelled = true;
    };
  }, [opened, rows, unlocked, workspace]);
  return (row: IndexedAgentSession): string | undefined => {
    if (!row.sealedTitle) return undefined;
    if (!unlocked) return "Locked";
    return opened[agentSessionKey(row)]?.title.trim() || undefined;
  };
}

/**
 * Opens an indexed agent session: its chat when Radium has one, otherwise a personal chat bound to
 * it (`acp.openSession`). The owner creates the chat keys here, seals the session's title to the
 * new chat key, and signs the import proof that binds the agent session to the chat. `pending`
 * holds the rows being opened so repeated clicks are ignored.
 */
export function useOpenAgentSession() {
  const client = useTRPCClient();
  const navigate = useNavigate();
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());

  async function openChat(workspace: string, row: IndexedAgentSession) {
    const title = row.sealedTitle
      ? await openAgentIndexTitle({
          workspaceId: workspace,
          workerId: row.workerId,
          agentId: row.agentId,
          sessionId: row.sessionId,
          sealedTitle: row.sealedTitle,
        })
      : "";
    const keys = await createChatKeys({ workspaceId: workspace, scope: "personal" });
    const sealedTitle = title.trim()
      ? await sealTitle({ title: title.trim() }, { ...keys, workspaceId: workspace })
      : undefined;
    const { chatId } = await client.acp.openSession.mutate({
      workspace,
      worker: row.workerId,
      agentId: row.agentId,
      sessionId: row.sessionId,
      keys: keys.keys,
      ...(sealedTitle ? { sealedTitle } : {}),
    });
    // Another client may have opened the session first; then the chat has its own keys and
    // binding, and ours are discarded.
    const state = await client.e2ee.chatKeys.query({ chatId });
    if (state.e2eeId !== keys.e2eeId) {
      keys.seed.fill(0);
      return chatId;
    }
    rememberChatSeed(chatId, keys.e2eeId, keys.epoch, keys.seed);
    await publishAcpBinding({
      chatId,
      e2eeId: keys.e2eeId,
      scope: "personal",
      members: [],
      version: 1,
      importProof: await signImportProof({
        workspaceId: workspace,
        workerId: row.workerId,
        chatId,
        agentId: row.agentId,
        sessionId: row.sessionId,
      }),
    });
    return chatId;
  }

  async function openRow(workspace: string, row: IndexedAgentSession) {
    const key = agentSessionKey(row);
    if (pending.has(key)) return;
    setPending((current) => new Set(current).add(key));
    try {
      const chatId = row.chatId ?? (await openChat(workspace, row));
      await navigate({ to: "/chat/$chatId", params: { chatId } });
    } catch (error) {
      showError(error);
    } finally {
      setPending((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  }

  return { pending, openRow };
}

/** One agent's indexed sessions (Home → Agents), newest first, with its sync state. */
export function AgentSessions({
  workspace,
  agent,
  reports,
  workers,
  workersLoaded,
  projects,
  query,
  now,
  presenceNow,
}: {
  workspace: string;
  agent: Pick<AgentDefinition, "agentId" | "name" | "icon">;
  /** The agent's reports from active Workers. */
  reports: AgentReport[];
  workers: Worker[];
  workersLoaded: boolean;
  projects: ProjectSummary[];
  query: string;
  now: number;
  presenceNow: number;
}) {
  const trpc = useTRPC();
  const syncAgentSessions = useSyncAgentSessions();
  const { pending, openRow } = useOpenAgentSession();
  const search = query.trim().toLowerCase();
  const index = useInfiniteQuery(
    trpc.acp.sessionIndex.infiniteQueryOptions(
      { workspace, agentId: agent.agentId, limit: INDEX_PAGE_SIZE },
      { getNextPageParam: (page) => page.continueCursor },
    ),
  );
  const results = useMemo(() => index.data?.pages.flatMap((page) => page.page) ?? [], [index.data]);
  const titleOf = useAgentSessionTitles(workspace, results);
  // A string key keeps the sync effect from re-running on every new `reports` array.
  const syncWorkers = JSON.stringify(reports.map((report) => report.workerId));
  useEffect(() => {
    void syncAgentSessions(workspace, agent.agentId, JSON.parse(syncWorkers) as string[]).catch(
      reportSyncError,
    );
  }, [agent.agentId, syncAgentSessions, syncWorkers, workspace]);

  const states = reports.flatMap((report) => (report.sessionsSync ? [report.sessionsSync] : []));
  const syncing = states.some((state) => state.status === "running");
  const failed = states.some((state) => state.status === "failed");
  const latest = states.filter((state) => state.status === "done").sort((a, b) => b.at - a.at)[0];
  // Titles exist only here, so search filters the pages loaded so far and pulls more pages until
  // enough rows match (or the index is exhausted).
  const rows = search
    ? results.filter((row) => titleOf(row)?.toLowerCase().includes(search))
    : results;
  const canLoadMore = index.hasNextPage && !index.isFetchingNextPage;
  const { fetchNextPage } = index;
  useEffect(() => {
    if (search && canLoadMore && rows.length < SEARCH_MIN_MATCHES) void fetchNextPage();
  }, [canLoadMore, fetchNextPage, rows.length, search]);
  const groups = groupByRecency(rows, now, (row) => row.updatedAt);
  const multipleWorkers = new Set(reports.map((report) => report.workerId)).size > 1;
  return (
    <>
      <header className="flex h-10 items-center gap-2.5 pr-1.5 pl-3">
        <AcpAgentIcon icon={agent.icon} name={agent.name} className="size-4" />
        <h1 className="min-w-0 flex-1 truncate text-base font-medium" title={agent.name}>
          {agent.name}
        </h1>
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          {syncing ? (
            <>
              <Spinner /> Syncing…
            </>
          ) : failed ? (
            "Sync failed"
          ) : latest ? (
            `Synced ${formatRelativeTime(latest.at, now)}`
          ) : null}
        </span>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={`Refresh ${agent.name} sessions`}
          onClick={() => {
            void syncAgentSessions(
              workspace,
              agent.agentId,
              JSON.parse(syncWorkers) as string[],
            ).catch(showError);
          }}
        >
          <RefreshCwIcon />
        </Button>
      </header>
      {index.error ? (
        <p role="alert" className="px-3 text-sm text-destructive">
          {index.error.message}
        </p>
      ) : index.isPending ? (
        <div
          className="flex flex-col gap-4 px-3"
          aria-busy="true"
          aria-label="Loading agent sessions"
        >
          {Array.from({ length: 5 }, (_, item) => (
            <Skeleton key={item} className="h-8 w-full" />
          ))}
        </div>
      ) : groups.length === 0 ? (
        <Empty className="border-0">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              {syncing ? <Spinner /> : <MessageSquareDashedIcon />}
            </EmptyMedia>
            <EmptyTitle>
              {syncing
                ? "Syncing sessions…"
                : search
                  ? "No matching sessions"
                  : "No agent sessions yet"}
            </EmptyTitle>
            <EmptyDescription>
              {search
                ? `No sessions match “${query}”.`
                : `Sessions from ${agent.name} appear here.`}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        groups.map((group) => (
          <div key={group.label} className="flex flex-col gap-1">
            <h2 className="flex h-8 items-center px-3 text-sm font-normal text-subtle-foreground">
              {group.label}
            </h2>
            <ul className="flex flex-col">
              {group.sessions.map((row) => {
                const key = agentSessionKey(row);
                const project = projects.find((item) => item.id === row.project);
                const worker = workers.find((item) => item.workerId === row.workerId);
                const offline =
                  workersLoaded &&
                  presenceNow > 0 &&
                  (!worker || !isWorkerOnline(worker.lastSeenAt, presenceNow));
                const directory =
                  project?.name ??
                  (row.cwd
                    .replace(/[\\/]+$/, "")
                    .split(/[\\/]/)
                    .pop() ||
                    row.cwd);
                const title = titleOf(row);
                return (
                  <li key={key}>
                    <button
                      type="button"
                      onClick={() => void openRow(workspace, row)}
                      disabled={pending.has(key)}
                      className="flex h-10 w-full items-center gap-2.5 rounded-xl px-3 text-left text-sm outline-none transition-colors hover:bg-accent focus-visible:ring-3 focus-visible:ring-ring/30 disabled:opacity-60"
                    >
                      {pending.has(key) ? (
                        <Spinner />
                      ) : project ? (
                        <ProjectGlyph project={project} />
                      ) : (
                        <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                      )}
                      <span
                        className={`min-w-0 flex-1 truncate ${title ? "" : "text-muted-foreground"}`}
                      >
                        {title || "Untitled session"}
                      </span>
                      <span
                        className="max-w-32 truncate text-xs text-muted-foreground"
                        title={row.cwd}
                      >
                        {directory}
                      </span>
                      {multipleWorkers ? (
                        <span
                          className="max-w-24 truncate text-xs text-muted-foreground"
                          title={worker?.name ?? row.workerId}
                        >
                          {worker?.name ?? row.workerId}
                        </span>
                      ) : null}
                      {offline ? (
                        <span className="shrink-0 text-xs text-muted-foreground">Offline</span>
                      ) : null}
                      <time
                        dateTime={new Date(row.updatedAt).toISOString()}
                        title={new Date(row.updatedAt).toLocaleString()}
                        className="shrink-0 text-xs text-subtle-foreground tabular-nums"
                      >
                        {formatRelativeTime(row.updatedAt, now)}
                      </time>
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        ))
      )}
      {index.isFetchingNextPage ? (
        <Spinner className="self-center text-muted-foreground" />
      ) : index.hasNextPage ? (
        <Button
          variant="outline"
          size="sm"
          className="self-center"
          onClick={() => void fetchNextPage()}
        >
          Load more
        </Button>
      ) : null}
    </>
  );
}
