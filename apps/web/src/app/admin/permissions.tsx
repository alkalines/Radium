import { createFileRoute } from "@tanstack/react-router";

import { InstanceAdminPanel } from "@/components/admin/instance-admin-panel";
import { requireSession } from "@/lib/require-session";

export const Route = createFileRoute("/admin/permissions")({
  staticData: {
    pageTitle: "Permissions",
    screen: "admin",
  },
  async beforeLoad({ context: { queryClient }, location }) {
    const session = await requireSession({ queryClient, location });
    return { session };
  },
  component: () => <InstanceAdminPanel section="permissions" />,
});
