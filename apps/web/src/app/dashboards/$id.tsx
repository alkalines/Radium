import { createFileRoute } from "@tanstack/react-router";

import { requireSession } from "@/lib/require-session";

/**
 * One dashboard. The Window renders it in its own Tab, one per dashboard (like the chat routes),
 * so filters and loaded data survive a visit to another Tab.
 */
export const Route = createFileRoute("/dashboards/$id")({
  staticData: {
    pageTitle: "Dashboard",
    screen: "dashboard",
  },
  async beforeLoad({ context: { queryClient }, location }) {
    const session = await requireSession({ queryClient, location });
    return { session };
  },
  component: () => null,
});
