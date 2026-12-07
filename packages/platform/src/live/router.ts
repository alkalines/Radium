import { readSession } from "../auth/session";
import { router } from "../trpc/init";
import { sessionProcedure } from "../trpc/procedures";
import { type Invalidation, invalidationFeed } from "./invalidations";
import { liveInput, liveSubscription } from "./subscription";

export const liveRouter = router({
  /**
   * The signed-in user's invalidation feed: query keys to refetch after writes that concern them
   * (`invalidate` in `./invalidations.ts`). Starts at the current end; a `sync` with `reset: true`
   * means invalidations were missed and every query should be refetched. The session watch ends
   * the follow when the session ends, on WebSocket (socket close) and SSE (no socket) alike.
   */
  invalidations: sessionProcedure.input(liveInput).subscription(({ ctx, input, signal }) =>
    liveSubscription(ctx, {
      topic: invalidationFeed(ctx.identity.id),
      lastEventId: input.lastEventId,
      from: "end",
      signal,
      currentSessionId: async () => (await readSession(ctx.auth, ctx.headers))?.session.id ?? null,
      parse: (data) => JSON.parse(data) as Invalidation,
    }),
  ),
});
