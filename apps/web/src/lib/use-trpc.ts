import { useRouteContext } from "@tanstack/react-router";

import type { TRPC } from "@/lib/trpc";

/** The packages/server tRPC query options of the router this component renders under. */
export function useTRPC(): TRPC {
  return useRouteContext({ from: "__root__" }).trpc;
}
