import { useState } from "react";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import type {
  DashboardAction,
  DashboardHistoryEntry,
  DashboardView,
} from "contracts/chatroom/dashboards";
import { toast } from "sonner";

import { GroupList, Row, RowBlock } from "@/components/harness/group-list";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { openDashboardContent, reviseDashboard } from "@/lib/crypto/dashboard-keys";
import { useKeyStatus } from "@/lib/crypto/use-key-status";
import { useTRPC, useTRPCClient } from "@/lib/use-trpc";
import { ChatReference } from "./chat-reference";

const actionLabels = {
  create: "Created",
  edit: "Edited",
  rename: "Renamed",
  restore: "Restored an earlier version",
} satisfies Record<DashboardAction, string>;

/** Every change of a dashboard, newest first. Restoring one saves it as a new revision. */
export function DashboardHistoryDialog({
  dashboard,
  isOpen,
  onOpenChange,
}: {
  dashboard: DashboardView;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={isOpen} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100svh-4rem)] grid-rows-[auto_minmax(0,1fr)_auto] gap-4 sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Dashboard history</DialogTitle>
          <DialogDescription>
            Restoring a revision adds it on top. Nothing in the history is lost.
          </DialogDescription>
        </DialogHeader>
        <div className="-mx-6 min-h-0 overflow-y-auto px-6">
          <HistoryList dashboard={dashboard} />
        </div>
        <DialogFooter>
          <DialogClose asChild>
            <Button size="sm">Done</Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function HistoryList({ dashboard }: { dashboard: DashboardView }) {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const queryClient = useQueryClient();
  const isUnlocked = useKeyStatus().state === "unlocked";
  const [restoring, setRestoring] = useState<number>();
  const input = { dashboard: dashboard.id };
  const history = useInfiniteQuery({
    // Under the procedure's own key, so changes elsewhere refresh every loaded page.
    queryKey: [...trpc.dashboards.history.queryKey(input), "pages"],
    queryFn: ({ pageParam }) => client.dashboards.history.query({ ...input, before: pageParam }),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (page) => (page.more ? page.entries.at(-1)?.revision : undefined),
  });

  async function restore(revision: number) {
    setRestoring(revision);
    try {
      const served = await client.dashboards.revision.query({ ...input, revision });
      const content = await openDashboardContent(dashboard, served);
      await reviseDashboard(dashboard.id, "restore", () => content);
      await queryClient.invalidateQueries(trpc.dashboards.pathFilter());
      toast.success(`Revision ${revision} restored.`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The revision was not restored.");
    } finally {
      setRestoring(undefined);
    }
  }

  if (history.error) {
    return <p className="text-sm text-muted-foreground">{history.error.message}</p>;
  }
  if (!history.data) return <Skeleton className="h-12 w-full rounded-2xl" />;
  return (
    <GroupList>
      {history.data.pages.flatMap(({ entries }) =>
        entries.map((entry) => (
          <Row
            key={entry.revision}
            title={actionLabels[entry.action]}
            tag={entry.revision === dashboard.revision ? "Current" : undefined}
            description={<EntryDetail entry={entry} />}
          >
            {entry.revision === dashboard.revision ? null : (
              <Button
                variant="outline"
                size="sm"
                disabled={restoring !== undefined || !isUnlocked}
                aria-label={`Restore revision ${entry.revision}`}
                onClick={() => void restore(entry.revision)}
              >
                {restoring === entry.revision ? <Spinner data-icon="inline-start" /> : null}
                Restore
              </Button>
            )}
          </Row>
        )),
      )}
      {history.hasNextPage ? (
        <RowBlock className="items-center">
          <Button
            variant="outline"
            size="sm"
            disabled={history.isFetchingNextPage}
            onClick={() => void history.fetchNextPage()}
          >
            Load more
          </Button>
        </RowBlock>
      ) : null}
    </GroupList>
  );
}

function EntryDetail({ entry }: { entry: DashboardHistoryEntry }) {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <span className="shrink-0">{entry.user?.name ?? "Deleted account"}</span>
      <span className="shrink-0 tabular-nums">{new Date(entry.createdAt).toLocaleString()}</span>
      {entry.chat ? (
        <ChatReference
          chat={entry.chat}
          fallback={
            <span className="truncate font-mono text-[13px]" title={entry.chat.id}>
              {entry.chat.id}
            </span>
          }
        />
      ) : null}
    </span>
  );
}
