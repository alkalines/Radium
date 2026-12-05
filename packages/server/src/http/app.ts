import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { Hono } from "hono";

import { prepareAuthRequest } from "platform/auth/ingress";
import { createChatRoutes } from "chatroom/chats/http";
import { filesRoutes, limitUploadBody } from "../files/routes";
import { createGatewayRoutes } from "gateway/gateway/http";
import { createSubscriptionRoutes } from "gateway/subscriptions/routes";
import { checkHealth } from "platform/system/health";
import { createContext } from "platform/trpc/context";
import { logTRPCError } from "platform/trpc/init";
import { appRouter } from "../trpc/router";
import type { Services } from "./services";

export const TRPC_ENDPOINT = "/api/trpc";

/**
 * The HTTP surface behind Nitro's server entry. WebSocket upgrades never reach it: `/api/ws` is a
 * Nitro route (see `nitro.config.ts`). `services` resolves the process-wide services
 * (`getServices` in production, test services in tests).
 *
 * tRPC is mounted with its own Fetch adapter rather than `@hono/trpc-server`, whose options are
 * typed against `AnyRouter` and would drop the context type.
 */
export function createApp(services: () => Promise<Services>) {
  const app = new Hono();

  // Unauthenticated liveness/readiness probe for proxies and orchestrators.
  app.get("/api/health", async (c) => {
    const { ports } = await services();
    const health = await checkHealth(ports);
    return c.json(health, health.status === "ok" ? 200 : 503);
  });

  // Better Auth (sign-up/in, sessions, OPAQUE), behind the ingress policy of `../auth/ingress.ts`.
  app.all("/api/auth/*", async (c) => {
    const { env, auth } = await services();
    const prepared = await prepareAuthRequest(c.req.raw, env);
    if (prepared instanceof Response) return prepared;
    return auth.handler(prepared);
  });

  app.route(
    "/",
    createChatRoutes(async () => (await services()).chatroom.deps),
  );
  app.route("/", filesRoutes(services));
  app.route(
    "/",
    createSubscriptionRoutes(async () => (await services()).gateway.deps),
  );
  app.route(
    "/",
    createGatewayRoutes(async () => (await services()).gateway.deps),
  );

  app.use(`${TRPC_ENDPOINT}/*`, limitUploadBody);
  app.all(`${TRPC_ENDPOINT}/*`, async (c) => {
    const resolved = await services();
    return fetchRequestHandler({
      endpoint: TRPC_ENDPOINT,
      req: c.req.raw,
      router: appRouter,
      createContext: () => createContext(resolved, { request: c.req.raw, connectionParams: null }),
      onError: logTRPCError,
    });
  });

  return app;
}
