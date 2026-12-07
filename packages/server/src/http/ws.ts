import { defineWebSocketHandler } from "nitro";

import { createContext } from "platform/trpc/context";
import { logTRPCError } from "platform/trpc/init";
import { appRouter } from "../trpc/router";
import { createTRPCWebSocketHooks } from "platform/trpc/ws-bridge";
import { getServices, trackSocketLifecycle } from "./services";

/**
 * `/api/ws`: the one WebSocket per browser Tab or Worker, serving the whole tRPC router. Browser
 * calls authenticate from the session cookie of the upgrade request (`sessionProcedure` reads it
 * from `ctx.headers` on every call), and the socket closes when that session ends. Workers send
 * their access token as `connectionParams.token` (`workerProcedure`); their socket closes when
 * the token expires or the Worker is revoked. Both lifecycles are tracked independently: the
 * credential a client happens to send never skips the other registry (`trackSocketLifecycle`).
 */
const { hooks } = createTRPCWebSocketHooks({
  router: appRouter,
  createContext: async ({ request, connectionParams, socket }) => {
    const services = await getServices();
    await trackSocketLifecycle(services, socket, connectionParams?.token);
    return createContext(services, { request, connectionParams });
  },
  onError: logTRPCError,
});

export default defineWebSocketHandler(hooks);
