import { defineWebSocketHandler } from "nitro";

import { createContext } from "../trpc/context";
import { logTRPCError } from "../trpc/init";
import { appRouter } from "../trpc/router";
import { createTRPCWebSocketHooks } from "../trpc/ws-bridge";
import { getServices } from "./services";

/**
 * `/api/ws`: the one WebSocket per browser Tab or Worker, serving the whole tRPC router. Browser
 * calls authenticate from the session cookie of the upgrade request (`sessionProcedure` reads it
 * from `ctx.headers` on every call).
 */
const { hooks } = createTRPCWebSocketHooks({
  router: appRouter,
  createContext: async ({ request, connectionParams }) => {
    return createContext(await getServices(), { request, connectionParams });
  },
  onError: logTRPCError,
});

export default defineWebSocketHandler(hooks);
