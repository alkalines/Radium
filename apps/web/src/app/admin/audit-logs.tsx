import { createFileRoute } from "@tanstack/react-router";

import { InstanceAdminPanel } from "@/components/admin/instance-admin-panel";
import { requireSession } from "@/lib/require-session";

export const Route = createFileRoute("/admin/audit-logs")({
  staticData: {
    pageTitle: "Audit Logs",
    screen: "admin",
  },
  async beforeLoad({ context: { queryClient }, location }) {
    const session = await requireSession({ queryClient, location });
    return { session };
  },
  component: () => <InstanceAdminPanel section="audit-logs" />,
});
