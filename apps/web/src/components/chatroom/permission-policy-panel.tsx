import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type PermissionPolicy, permissionPolicySchema } from "contracts/chatroom/dashboards";
import { toast } from "sonner";

import { GroupList, Row } from "@/components/harness/group-list";
import { WorkspacePageHeader } from "@/components/settings/workspace-page-header";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { useWorkspace } from "@/components/workspaces/workspace-provider";
import { useTRPC } from "@/lib/use-trpc";

const choice = permissionPolicySchema.shape.createDashboards;

const rows = [
  {
    key: "createDashboards",
    title: "Create dashboards",
    description: "Save an agent's finished draft as a Personal dashboard.",
  },
  {
    key: "editDashboards",
    title: "Edit dashboards",
    description: "Let agents read and change dashboards you manage.",
  },
] as const satisfies readonly { key: keyof PermissionPolicy; title: string; description: string }[];

/**
 * The person's own permission policy in the current workspace, open to every member: what their
 * unlocked browser may answer for them. It applies to their messages only.
 */
export function PermissionPolicyPanel() {
  const { workspaceId } = useWorkspace();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const input = { workspace: workspaceId ?? "" };
  const { data: policy } = useQuery(
    trpc.permissions.policy.queryOptions(input, { enabled: workspaceId !== undefined }),
  );
  const setPolicy = useMutation(
    trpc.permissions.setPolicy.mutationOptions({
      onSuccess: () => queryClient.invalidateQueries(trpc.permissions.policy.queryFilter(input)),
      onError: (error) => toast.error(error.message),
    }),
  );

  return (
    <>
      <WorkspacePageHeader
        title="Permission policy"
        description="Applies to your messages in this workspace."
      />
      <GroupList title="Dashboards">
        {rows.map(({ key, title, description }) => (
          <Row key={key} title={title} description={description}>
            {policy ? (
              <Select
                value={policy[key]}
                disabled={setPolicy.isPending}
                onValueChange={(value) =>
                  setPolicy.mutate({ ...input, [key]: choice.parse(value) })
                }
              >
                <SelectTrigger size="sm" aria-label={title}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="end">
                  <SelectItem value="ask">Ask first</SelectItem>
                  <SelectItem value="allow">Allow automatically</SelectItem>
                </SelectContent>
              </Select>
            ) : (
              <Skeleton className="h-7 w-32" />
            )}
          </Row>
        ))}
      </GroupList>
      <p className="px-4 text-sm text-muted-foreground">
        In chats other people can open, agents still ask before they read or change a dashboard.
        Automatic answers need the chat open on a device where you are unlocked.
      </p>
    </>
  );
}
