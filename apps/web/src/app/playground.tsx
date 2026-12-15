import { createFileRoute } from "@tanstack/react-router";

import { PlaygroundScreen } from "@/components/gateway/playground/playground-screen";
import { requireSession } from "@/lib/require-session";

/**
 * The owner-only Gateway Playground workbench. It owns the Panel itself (no Session Tab), so the
 * URL is `/playground` rather than a mode inside a draft chat; `generation` reopens a saved run
 * from Home.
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
  component: function PlaygroundRoute() {
    const { generation } = Route.useSearch();
    return <PlaygroundScreen generation={generation} />;
  },
});
