import { createFileRoute } from "@tanstack/react-router";

import { requireSession } from "@/lib/require-session";

/**
 * The owner-only Gateway Playground. `/playground` focuses the Window's single Playground Tab, and
 * the Window renders the workbench itself (like the chat routes), so a visit from another Tab
 * keeps that Tab's editor, response and Temporary state mounted. `generation` reopens a saved run
 * from Home in the same Tab.
 */
export const Route = createFileRoute("/playground")({
  staticData: {
    pageTitle: "Playground",
    screen: "playground",
  },
  validateSearch: (search: Record<string, unknown>): { generation?: string } => ({
    generation: typeof search.generation === "string" ? search.generation : undefined,
  }),
  async beforeLoad({ context: { queryClient }, location }) {
    const session = await requireSession({ queryClient, location });
    return { session };
  },
  component: () => null,
});
