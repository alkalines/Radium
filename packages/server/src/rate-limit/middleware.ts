import { experimental_standaloneMiddleware, TRPCError } from "@trpc/server";

import type { Kv } from "../ports/kv";
import { takeRateLimit, type RateLimitName } from "./limits";

/**
 * tRPC middleware taking one unit of limit `name` for `keyOf({ ctx, input })` before the procedure
 * runs. Place it after the middleware that produces what `keyOf` reads (input is parsed by then).
 * Rejects with `TOO_MANY_REQUESTS`; the message and `cause` carry the wait but never the key.
 */
export function rateLimit<TCtx extends { kv: Kv }, TInput = unknown>(
  name: RateLimitName,
  keyOf: (opts: { ctx: TCtx; input: TInput }) => string,
) {
  return experimental_standaloneMiddleware<{ ctx: TCtx; input: TInput }>().create(
    async ({ ctx, input, next }) => {
      const result = await takeRateLimit(ctx.kv, name, keyOf({ ctx: ctx as TCtx, input }));
      if (!result.ok) {
        const retryAfterSeconds = Math.ceil(result.retryAfterMs / 1000);
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: `Too many requests. Retry in ${retryAfterSeconds}s.`,
          cause: Object.assign(new Error("rate limited"), {
            limit: name,
            retryAfterMs: result.retryAfterMs,
          }),
        });
      }
      return next();
    },
  );
}
