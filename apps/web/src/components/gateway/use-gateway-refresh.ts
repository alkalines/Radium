import { useQueryClient } from "@tanstack/react-query";

import { useTRPC } from "@/lib/use-trpc";

/**
 * Mutation options that refetch every `gateway.*` query once a Gateway change lands. The server
 * also announces each change on the live feed; refreshing here makes the page's own edits show at
 * once.
 */
export function useGatewayRefresh() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  return { onSuccess: () => queryClient.invalidateQueries(trpc.gateway.pathFilter()) };
}
