import { createRouter } from "@tanstack/react-router";
import { QueryClient } from "@tanstack/react-query";
import { setupRouterSsrQueryIntegration } from "@tanstack/react-router-ssr-query";
import { ConvexQueryClient } from "@convex-dev/react-query";
import { createServerClient, createTRPC } from "./lib/trpc";
import { routeTree } from "./routeTree.gen";

/** Creates the app router with a Convex-backed query client and the packages/server tRPC options for this render. */
export function getRouter() {
  const convexUrl = (import.meta as any).env.VITE_CONVEX_URL!;
  if (!convexUrl) {
    console.error("missing envar VITE_CONVEX_URL");
  }
  // Convex has no auth now: identity is the Better Auth session cookie read by packages/server,
  // and each Convex domain moves there. Convex functions that still need an identity answer
  // "Unauthenticated" until their domain moves, so subscriptions must not wait for a token that
  // will never arrive (`expectAuth: true` would hold every query forever).
  const convexQueryClient = new ConvexQueryClient(convexUrl, { expectAuth: false });

  const queryClient: QueryClient = new QueryClient({
    defaultOptions: {
      queries: {
        queryKeyHashFn: convexQueryClient.hashFn(),
        queryFn: convexQueryClient.queryFn(),
      },
    },
  });
  convexQueryClient.connect(queryClient);
  const trpcClient = createServerClient();
  const trpc = createTRPC(trpcClient, queryClient);

  const router = createRouter({
    routeTree,
    defaultPreload: "intent",
    context: { queryClient, convexQueryClient, trpc, trpcClient },
    scrollRestoration: true,
  });
  setupRouterSsrQueryIntegration({ router, queryClient });

  return router;
}
