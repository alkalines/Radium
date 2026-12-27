import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { LayoutDashboardIcon } from "lucide-react";

import { DashboardActionsMenu } from "@/components/dashboards/dashboard-actions-menu";
import { useDashboardTitles } from "@/components/dashboards/use-dashboard-titles";
import { audienceLabels } from "@/components/harness/audience-menu";
import { GroupList, Row, RowBlock, Tag } from "@/components/harness/group-list";
import { WorkspacePageHeader } from "@/components/settings/workspace-page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { useWorkspace } from "@/components/workspaces/workspace-provider";
import { useTRPC } from "@/lib/use-trpc";

/**
 * The dashboards the reader manages in the current workspace: their own and, for the owner, every
 * Workspace one. It must give no hint of dashboards other members keep to themselves.
 */
export function DashboardsPanel() {
  const { workspaceId } = useWorkspace();
  const trpc = useTRPC();
  const { data: dashboards, error } = useQuery(
    trpc.dashboards.managed.queryOptions(
      { workspace: workspaceId ?? "" },
      { enabled: workspaceId !== undefined },
    ),
  );
  const titleOf = useDashboardTitles(dashboards);

  let rows = (
    <RowBlock>
      <Skeleton className="h-4 w-40" />
    </RowBlock>
  );
  if (error) {
    rows = <RowBlock className="text-sm text-muted-foreground">{error.message}</RowBlock>;
  } else if (dashboards?.length === 0) {
    rows = (
      <RowBlock className="text-sm text-muted-foreground">
        You do not manage any dashboards in this workspace.
      </RowBlock>
    );
  } else if (dashboards) {
    rows = (
      <>
        {dashboards.map((dashboard) => {
          const title = titleOf(dashboard);
          const chats = `${dashboard.allowedChats} allowed ${dashboard.allowedChats === 1 ? "chat" : "chats"}`;
          return (
            <Row
              key={dashboard.id}
              icon={LayoutDashboardIcon}
              title={
                <Link
                  to="/dashboards/$id"
                  params={{ id: dashboard.id }}
                  className="underline-offset-4 hover:underline"
                >
                  {title.text}
                </Link>
              }
              tag={[
                dashboard.enabled ? null : <Tag key="off">Off</Tag>,
                dashboard.agentsLocked ? <Tag key="locked">Locked</Tag> : null,
              ]}
              description={[
                audienceLabels[dashboard.scope],
                chats,
                ...(dashboard.isCreator ? [] : [dashboard.creator.name]),
              ].join(" · ")}
            >
              <DashboardActionsMenu dashboard={dashboard} title={title} />
            </Row>
          );
        })}
      </>
    );
  }

  return (
    <>
      <WorkspacePageHeader
        title="Dashboards"
        description="The dashboards you manage: who can open them and which chats' agents may use them."
      />
      <GroupList>{rows}</GroupList>
    </>
  );
}
