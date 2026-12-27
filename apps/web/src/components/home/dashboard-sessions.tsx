import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { DashboardView } from "contracts/chatroom/dashboards";
import { LayoutDashboardIcon, RotateCcwIcon, SquarePenIcon } from "lucide-react";

import { DashboardActionsMenu } from "@/components/dashboards/dashboard-actions-menu";
import { type OpenedTitle, useDashboardTitles } from "@/components/dashboards/use-dashboard-titles";
import { audienceLabels } from "@/components/harness/audience-menu";
import { Tag } from "@/components/harness/group-list";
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
import { useTRPC } from "@/lib/use-trpc";
import { formatRelativeTime, groupByRecency } from "./recency";

/**
 * Home's Dashboards section, for every member: the dashboards they can open, most recently updated
 * first. Titles are opened on this device, so search covers them only while it is unlocked.
 */
export function DashboardSessions({
  workspace,
  query,
  now,
  onNewSession,
}: {
  workspace: string;
  query: string;
  now: number;
  onNewSession: () => void;
}) {
  const trpc = useTRPC();
  const {
    data: dashboards,
    error,
    refetch,
  } = useQuery(trpc.dashboards.list.queryOptions({ workspace }));
  const titleOf = useDashboardTitles(dashboards);

  if (error && !dashboards) {
    return (
      <Alert>
        <AlertTitle>Dashboards unavailable</AlertTitle>
        <AlertDescription>{error.message}</AlertDescription>
        <AlertAction>
          <Button variant="outline" size="sm" onClick={() => void refetch()}>
            <RotateCcwIcon data-icon="inline-start" />
            Try again
          </Button>
        </AlertAction>
      </Alert>
    );
  }
  if (!dashboards) {
    return (
      <div className="flex flex-col gap-1" aria-busy="true" aria-label="Loading dashboards">
        {Array.from({ length: 5 }, (_, index) => (
          <Skeleton key={index} className="mx-3 my-3 h-4" />
        ))}
      </div>
    );
  }
  if (dashboards.length === 0) {
    return (
      <Empty className="border-0">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <LayoutDashboardIcon />
          </EmptyMedia>
          <EmptyTitle>No dashboards yet</EmptyTitle>
          <EmptyDescription>
            Turn on Dashboards in a session&apos;s Tools, ask for one, then press Save on its card.
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button size="sm" onClick={onNewSession}>
            <SquarePenIcon data-icon="inline-start" />
            New session
          </Button>
        </EmptyContent>
      </Empty>
    );
  }

  const search = query.trim().toLowerCase();
  const rows = dashboards
    .map((dashboard) => ({ dashboard, title: titleOf(dashboard) }))
    .filter(({ dashboard, title }) =>
      `${title.text} ${dashboard.creator.name} ${audienceLabels[dashboard.scope]}`
        .toLowerCase()
        .includes(search),
    );
  return (
    <>
      <h1 className="sr-only">Dashboards</h1>
      {rows.length === 0 ? (
        <p className="px-3 text-sm text-muted-foreground">No dashboards match “{query}”.</p>
      ) : null}
      {groupByRecency(rows, now, (row) => row.dashboard.updatedAt).map((group) => (
        <div key={group.label} className="flex flex-col gap-1">
          <h2 className="flex h-8 items-center px-3 text-sm font-normal text-subtle-foreground">
            {group.label}
          </h2>
          <ul className="flex flex-col">
            {group.sessions.map(({ dashboard, title }) => (
              <DashboardRow key={dashboard.id} dashboard={dashboard} title={title} now={now} />
            ))}
          </ul>
        </div>
      ))}
    </>
  );
}

function DashboardRow({
  dashboard,
  title,
  now,
}: {
  dashboard: DashboardView;
  title: OpenedTitle;
  now: number;
}) {
  const updated = new Date(dashboard.updatedAt);
  return (
    <li className="group/session relative flex h-10 items-center gap-2.5 rounded-xl pr-1.5 pl-3 text-sm transition-colors hover:bg-accent has-data-[state=open]:bg-accent">
      <LayoutDashboardIcon className="size-4 shrink-0 text-muted-foreground" />
      {/* The overlay makes the whole Row open the dashboard; the menu sits above it. */}
      <Link
        to="/dashboards/$id"
        params={{ id: dashboard.id }}
        title={title.text}
        className="min-w-0 flex-1 truncate outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-3 focus-visible:after:ring-ring/30"
      >
        {title.text}
      </Link>
      {dashboard.enabled ? null : <Tag>Off</Tag>}
      <span
        className="max-w-40 truncate text-xs text-muted-foreground"
        title={dashboard.creator.name}
      >
        {dashboard.creator.name}
      </span>
      <span className="shrink-0 text-xs text-muted-foreground">
        {audienceLabels[dashboard.scope]}
      </span>
      <time
        dateTime={updated.toISOString()}
        title={updated.toLocaleString()}
        className="shrink-0 text-xs text-subtle-foreground tabular-nums"
      >
        {formatRelativeTime(dashboard.updatedAt, now)}
      </time>
      {dashboard.canManage ? (
        <DashboardActionsMenu
          dashboard={dashboard}
          title={title}
          triggerClassName="relative opacity-0 group-hover/session:opacity-100 group-focus-within/session:opacity-100 data-[state=open]:opacity-100"
        />
      ) : (
        // Keeps the time aligned with Rows that have a menu.
        <span aria-hidden="true" className="size-6 shrink-0" />
      )}
    </li>
  );
}
