import { createFileRoute } from "@tanstack/react-router";

import { HomeScreen } from "@/components/home/home-screen";
import { requireSession } from "@/lib/require-session";

/** Home and its addressable sections share one screen, so its search and filters survive a switch. */
export const Route = createFileRoute("/_home")({
  staticData: {
    screen: "home",
  },
  async beforeLoad({ context: { queryClient }, location }) {
    const session = await requireSession({ queryClient, location });
    return { session };
  },
  component: HomeScreen,
});
