import { createRouter } from "@tanstack/react-router";
import { QueryClient } from "@tanstack/react-query";
import { setupRouterSsrQueryIntegration } from "@tanstack/react-router-ssr-query";
import { createServerClient, createTRPC } from "./lib/trpc";
import { routeTree } from "./routeTree.gen";

/** Creates the app router with a query client and the packages/server tRPC options for this render. */
export function getRouter() {
  const queryClient = new QueryClient();
  const trpcClient = createServerClient();
  const trpc = createTRPC(trpcClient, queryClient);

  const router = createRouter({
    routeTree,
    defaultPreload: "intent",
    context: { queryClient, trpc, trpcClient },
    scrollRestoration: true,
  });
  setupRouterSsrQueryIntegration({ router, queryClient });

  return router;
}
