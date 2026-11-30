import { useRouteContext } from "@tanstack/react-router";

import type { ServerClient, TRPC } from "@/lib/trpc";

/** The packages/server tRPC query options of the router this component renders under. */
export function useTRPC(): TRPC {
  return useRouteContext({ from: "__root__" }).trpc;
}

/** The vanilla packages/server client of this router, for code that runs outside React (`lib/crypto`). */
export function useTRPCClient(): ServerClient {
  return useRouteContext({ from: "__root__" }).trpcClient;
}
