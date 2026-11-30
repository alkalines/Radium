import { defineWebSocketHandler } from "nitro";

import { createContext } from "../trpc/context";
import { logTRPCError } from "../trpc/init";
import { appRouter } from "../trpc/router";
import { createTRPCWebSocketHooks } from "../trpc/ws-bridge";
import { getServices } from "./services";

/**
 * `/api/ws`: the one WebSocket per browser Tab or Worker, serving the whole tRPC router. Browser
 * calls authenticate from the session cookie of the upgrade request (`sessionProcedure` reads it
 * from `ctx.headers` on every call), and the socket closes when that session ends.
 */
const { hooks } = createTRPCWebSocketHooks({
  router: appRouter,
  createContext: async ({ request, connectionParams, socket }) => {
    const services = await getServices();
    await services.sockets.track(socket);
    return createContext(services, { request, connectionParams });
  },
  onError: logTRPCError,
});

export default defineWebSocketHandler(hooks);
