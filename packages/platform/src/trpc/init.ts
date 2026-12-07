import { initTRPC, type TRPCError } from "@trpc/server";
import { z } from "zod";

import type { Context } from "./context";

/**
 * Creates a tRPC instance over the platform {@link Context}. The host's default instance
 * (below) is the one every domain router in this deployment builds on; embedders with a
 * different context wiring create their own via this factory.
 */
export function createTrpc(options: { isDev?: boolean } = {}) {
  const isDev = options.isDev ?? process.env.NODE_ENV !== "production";

  return initTRPC.context<Context>().create({
    isDev,
    // Subscriptions over SSE (`httpSubscriptionLink`, edge presets): pings keep an idle stream
    // under Bun's 10 s socket idle timeout and proxies' read timeouts, and let the client notice a
    // dead stream and reconnect with its `lastEventId`. WebSocket subscriptions are unaffected.
    sse: {
      ping: { enabled: true, intervalMs: 5_000 },
      client: { reconnectAfterInactivityMs: 15_000 },
    },
    errorFormatter({ shape, error }) {
      // Unexpected throws surface as INTERNAL_SERVER_ERROR carrying the original message (SQL, driver
      // errors). Production clients get a generic message; procedures that mean to tell the user
      // something throw a specific code instead.
      const message =
        !isDev && error.code === "INTERNAL_SERVER_ERROR" ? "Internal server error" : shape.message;

      return {
        ...shape,
        message,
        data: {
          ...shape.data,
          /** Field errors of a rejected input, for forms. */
          zodError:
            error.code === "BAD_REQUEST" && error.cause instanceof z.ZodError
              ? z.flattenError(error.cause)
              : null,
        },
      };
    },
  });
}

/**
 * The one tRPC instance. No data transformer: inputs and outputs are plain JSON, so timestamps are
 * epoch milliseconds and binary values are base64 strings, declared in each procedure's zod
 * schemas. That keeps payloads readable by every client (web, Worker, CLIs) without a shared codec.
 */
const t = createTrpc();

export const router = t.router;
export const publicProcedure = t.procedure;

/** Server-side log for failed calls; client errors (bad input, auth) are expected and not logged. */
export function logTRPCError({ error, path }: { error: TRPCError; path?: string }) {
  if (error.code !== "INTERNAL_SERVER_ERROR") return;
  console.error(`[trpc] ${path ?? "<no path>"} failed`, error.cause ?? error);
}
