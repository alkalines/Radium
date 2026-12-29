import { lazy, memo, type ReactNode, Suspense, useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { DashboardContent } from "contracts/chatroom/dashboards";
import {
  CircleSlashIcon,
  LockKeyholeIcon,
  PowerOffIcon,
  RefreshCwIcon,
  TriangleAlertIcon,
  UsersIcon,
} from "lucide-react";

import { EncryptionNotice } from "@/components/auth/encryption-notice";
import { audienceLabels } from "@/components/harness/audience-menu";
import { HtmlViewsAllowed } from "@/components/session/openui";
import type { SessionTabHint } from "@/components/session/session-screen";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { openDashboardContent } from "@/lib/crypto/dashboard-keys";
import { useKeyStatus } from "@/lib/crypto/use-key-status";
import { useTRPC } from "@/lib/use-trpc";
import { DashboardActionsMenu } from "./dashboard-actions-menu";
import { useDashboardTitle } from "./use-dashboard-titles";

// Lazy on purpose: the renderer and its charts stay out of the app until a dashboard opens.
const DashboardRenderer = lazy(() => import("./dashboard-renderer"));

/**
 * One dashboard's Tab: its latest revision at full width, with live data. The program is opened on
 * this device, and nothing runs before the Tab is first shown.
 */
export const DashboardScreen = memo(function DashboardScreen({
  tabId,
  dashboardId,
  isActive,
  onTabHint,
  onUnavailable,
}: {
  tabId: string;
  dashboardId: string;
  isActive: boolean;
  onTabHint: (tabId: string, hint: SessionTabHint) => void;
  onUnavailable: (tabId: string) => void;
}) {
  const trpc = useTRPC();
  const isUnlocked = useKeyStatus().state === "unlocked";
  const { data: dashboard, error } = useQuery(
    trpc.dashboards.get.queryOptions({ dashboard: dashboardId }, { retry: false }),
  );
  const opened = useDashboardTitle(dashboard);
  const openTitle = opened?.state === "open" ? opened.text : undefined;
  const [refreshes, setRefreshes] = useState(0);
  const [hasBeenShown, setHasBeenShown] = useState(isActive);
  if (isActive && !hasBeenShown) setHasBeenShown(true);
  const { data: settings } = useQuery(
    trpc.workspaces.settings.queryOptions(
      { workspace: dashboard?.workspace ?? "" },
      { enabled: dashboard !== undefined },
    ),
  );

  const [content, setContent] = useState<{ box: string; opened?: DashboardContent }>();
  const sealed = dashboard?.content;
  useEffect(() => {
    if (!isUnlocked || !hasBeenShown || !dashboard || !sealed) {
      if (!isUnlocked) setContent(undefined);
      return;
    }
    if (content?.box === sealed.program) return;
    let isCurrent = true;
    openDashboardContent(dashboard, sealed).then(
      (value) => {
        if (isCurrent) setContent({ box: sealed.program, opened: value });
      },
      () => {
        if (isCurrent) setContent({ box: sealed.program });
      },
    );
    return () => {
      isCurrent = false;
    };
  }, [content?.box, dashboard, hasBeenShown, isUnlocked, sealed]);

  useEffect(() => {
    if (openTitle) onTabHint(tabId, { title: openTitle, encrypted: true, runState: "idle" });
  }, [onTabHint, openTitle, tabId]);

  // Deleted or no longer shared while in the background: the Tab goes, like a Session's. The one
  // in view says why it is empty instead.
  const isGone = error?.data?.code === "NOT_FOUND";
  useEffect(() => {
    if (isGone && !isActive) onUnavailable(tabId);
  }, [isActive, isGone, onUnavailable, tabId]);

  let body: ReactNode;
  if (error) {
    body = isGone ? (
      <Notice
        icon={<CircleSlashIcon />}
        title="Dashboard not available"
        text="It does not exist, or it is not shared with you."
      />
    ) : (
      <Notice icon={<TriangleAlertIcon />} title="Could not load" text={error.message} />
    );
  } else if (dashboard && !dashboard.enabled) {
    body = (
      <Notice
        icon={<PowerOffIcon />}
        title="This dashboard is turned off"
        text={
          dashboard.canManage
            ? "Turn it on from its menu to load its data again."
            : `Ask ${dashboard.creator.name} to turn it on.`
        }
      />
    );
  } else if (!isUnlocked) {
    body = (
      <div className="flex flex-1 items-center justify-center gap-3 p-4">
        <span className="text-sm text-muted-foreground">Unlock to open this dashboard</span>
        <EncryptionNotice />
      </div>
    );
  } else if (content && !content.opened) {
    body = (
      <Notice
        icon={<TriangleAlertIcon />}
        title="Could not open this dashboard"
        text="Its content could not be verified or decrypted on this device."
      />
    );
  } else if (content?.opened) {
    body = (
      <HtmlViewsAllowed.Provider value={settings?.openUiHtmlView === true}>
        <Suspense fallback={<DashboardSkeleton />}>
          <DashboardRenderer
            dashboardId={dashboardId}
            program={content.opened.program}
            refreshes={refreshes}
          />
        </Suspense>
      </HtmlViewsAllowed.Provider>
    );
  } else {
    body = <DashboardSkeleton />;
  }

  const isLive = dashboard?.enabled === true && content?.opened !== undefined;
  return (
    <div className="flex h-full flex-col">
      <header className="flex h-11 shrink-0 items-center gap-2 px-4">
        {dashboard && opened && !error ? (
          <>
            <h1 className="min-w-0 truncate text-base font-medium" title={opened.text}>
              {opened.text}
            </h1>
            <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
              {dashboard.scope === "personal" ? (
                <LockKeyholeIcon className="size-3.5" />
              ) : (
                <UsersIcon className="size-3.5" />
              )}
              {audienceLabels[dashboard.scope]}
            </span>
            <div className="ml-auto flex shrink-0 items-center gap-1">
              <Button
                variant="ghost"
                size="sm"
                disabled={!isLive}
                onClick={() => setRefreshes((count) => count + 1)}
              >
                <RefreshCwIcon data-icon="inline-start" />
                Refresh
              </Button>
              {dashboard.canManage ? (
                <DashboardActionsMenu
                  dashboard={dashboard}
                  title={opened}
                  onDeleted={() => onUnavailable(tabId)}
                />
              ) : null}
            </div>
          </>
        ) : null}
      </header>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 pb-6">{body}</div>
    </div>
  );
});

function Notice({ icon, title, text }: { icon: ReactNode; title: string; text: string }) {
  return (
    <Empty className="border-0">
      <EmptyHeader>
        <EmptyMedia variant="icon">{icon}</EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{text}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

function DashboardSkeleton() {
  return (
    <div className="flex flex-col gap-4" role="status" aria-label="Loading dashboard">
      <Skeleton className="h-24 w-full" />
      <Skeleton className="h-64 w-full" />
    </div>
  );
}
