import { createFileRoute } from "@tanstack/react-router";

import { requireSession } from "@/lib/require-session";

/**
 * New-session draft Tab. The Window renders every open Session Tab itself (`SessionScreen`) and
 * keeps it mounted so background streams keep running, so this route renders nothing. `draft`
 * identifies one draft Tab when several are open; `project` preselects a Project for a new draft
 * (ignored once the Tab has restored choices or when the Project is not in its workspace), and
 * `dashboard` starts a new draft's prompt with that dashboard's link.
 */
export const Route = createFileRoute("/chat/")({
  staticData: {
    pageTitle: "New session",
    screen: "session",
  },
  validateSearch: (
    search: Record<string, unknown>,
  ): { draft?: string; project?: string; dashboard?: string } => ({
    draft: typeof search.draft === "string" ? search.draft : undefined,
    project: typeof search.project === "string" ? search.project : undefined,
    dashboard: typeof search.dashboard === "string" ? search.dashboard : undefined,
  }),
  async beforeLoad({ context: { queryClient }, location }) {
    const session = await requireSession({ queryClient, location });
    return { session };
  },
  component: () => null,
});
