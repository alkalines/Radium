import { useQuery } from "@tanstack/react-query";

import { authClient } from "@/lib/auth-client";
import { useTRPC } from "@/lib/use-trpc";

export type WorkspacePerson = { id: string; name: string };

/** Everyone else in a workspace, for member pickers. Empty while it loads. */
export function useWorkspacePeople(workspace: string | undefined): WorkspacePerson[] {
  const trpc = useTRPC();
  const { data: session } = authClient.useSession();
  const { data: state } = useQuery(
    trpc.e2ee.workspaceKeyState.queryOptions(
      { workspace: workspace ?? "" },
      { enabled: session !== null && workspace !== undefined },
    ),
  );
  const { data: names } = useQuery(
    trpc.e2ee.identityNames.queryOptions(
      { userIds: state?.members.map((member) => member.userId) ?? [] },
      { enabled: state !== undefined },
    ),
  );
  return (state?.members ?? [])
    .filter((member) => member.userId !== session?.user.id)
    .map((member) => ({
      id: member.userId,
      name: names?.find((entry) => entry.userId === member.userId)?.name ?? "Unknown member",
    }));
}
