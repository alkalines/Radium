import type { QueryClient } from "@tanstack/react-query";
import {
  createTRPCClient,
  createWSClient,
  httpBatchLink,
  httpLink,
  httpSubscriptionLink,
  isNonJsonSerializable,
  splitLink,
  wsLink,
  type TRPCClient,
  type TRPCLink,
} from "@trpc/client";
import { createServerOnlyFn } from "@tanstack/react-start";
import { getRequestHeaders } from "@tanstack/react-start/server";
import { createTRPCOptionsProxy } from "@trpc/tanstack-react-query";
import type { inferRouterInputs, inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "server/trpc";

import { serverOrigin } from "./server-origin";

let tabSocket: ReturnType<typeof createWSClient> | undefined;

/**
 * The Tab's one WebSocket to packages/server, shared by every subscription. Same origin as the page
 * (relayed by `src/server/api-ws.ts`, or routed directly by a reverse proxy), so the session cookie
 * authenticates the upgrade. Opened on the first subscription.
 */
function getTabSocket() {
  tabSocket ??= createWSClient({
    url: `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}/api/ws`,
    lazy: { enabled: true, closeMs: 0 },
    // Detects a dead connection (sleep, network change) within ~35 s so wsLink reconnects and
    // resumes tracked subscriptions from their last event ID.
    keepAlive: { enabled: true, intervalMs: 30_000, pongTimeoutMs: 5_000 },
  });
  return tabSocket;
}

/**
 * Drops the Tab's socket after an identity change. The server authenticates a socket from the
 * cookie of its upgrade request, so a socket opened as another user (or signed out) must be
 * replaced; `wsLink` reopens it for the subscriptions still running, resuming them from their
 * last event ID, and lazily for the next one otherwise. On the SSE transport there is no socket
 * to drop: `httpSubscriptionLink` reconnects with the current cookies and resumes from each
 * subscription's last event ID.
 */
export function reconnectTabSocket() {
  tabSocket?.connection?.ws.close();
}

/**
 * Subscription transport for this build: WebSocket (one socket per Tab) on Bun/Node servers, SSE
 * when the server is deployed on an edge preset that cannot hold WebSockets. The server router is
 * the same either way; only this client link changes, and `lastEventId` resume works over both.
 * Set `VITE_SUBSCRIPTION_TRANSPORT=sse` when building the web app against an edge server.
 */
function subscriptionLink(): TRPCLink<AppRouter> {
  if (import.meta.env.VITE_SUBSCRIPTION_TRANSPORT === "sse") {
    return httpSubscriptionLink({ url: "/api/trpc" });
  }
  return wsLink({ client: getTabSocket() });
}

/** The visitor's `cookie` header for the SSR request being rendered; absent in the browser bundle. */
const visitorCookie = createServerOnlyFn(() => getRequestHeaders().get("cookie"));

function createLinks(): TRPCLink<AppRouter>[] {
  if (typeof window === "undefined") {
    // SSR runs next to the server, so it calls it directly instead of through the public origin.
    // The visitor's session cookie is forwarded so session procedures resolve during SSR; it is
    // read per batch because one process renders many visitors.
    return [
      httpBatchLink({
        url: `${serverOrigin()}/api/trpc`,
        headers: () => {
          const cookie = visitorCookie();
          return cookie ? { cookie } : {};
        },
      }),
    ];
  }

  return [
    splitLink({
      condition: (op) => op.type === "subscription",
      true: subscriptionLink(),
      // `FormData` (file uploads) cannot be batched as JSON; it goes as its own request. So does
      // each call of a dashboard, or its slowest source would hold back all the others.
      false: splitLink({
        condition: (op) => op.path === "dashboards.run" || isNonJsonSerializable(op.input),
        true: httpLink({ url: "/api/trpc" }),
        false: httpBatchLink({ url: "/api/trpc" }),
      }),
    }),
  ];
}

/** The vanilla client for packages/server: queries and mutations over batched HTTP, subscriptions over the Tab's WebSocket (or SSE on edge builds). */
export function createServerClient() {
  return createTRPCClient<AppRouter>({ links: createLinks() });
}

export type ServerClient = TRPCClient<AppRouter>;

/**
 * TanStack Query options for every packages/server procedure (`trpc.system.health.queryOptions()`),
 * bound to the router's query client and `client`.
 */
export function createTRPC(client: ServerClient, queryClient: QueryClient) {
  return createTRPCOptionsProxy<AppRouter>({ client, queryClient });
}

export type TRPC = ReturnType<typeof createTRPC>;

/** Output types of every packages/server procedure (`RouterOutputs["gateway"]["keys"]["list"]`). */
export type RouterOutputs = inferRouterOutputs<AppRouter>;

/** Input types of every packages/server procedure. */
export type RouterInputs = inferRouterInputs<AppRouter>;
