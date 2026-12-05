import {
  isLoggingEnvelopeWithinLimits,
  LOGGING_PRODUCT,
  LOGGING_SOURCES,
  loggingEnvelopeSchema,
} from "contracts/logging";
import { z } from "zod";

import { logEvents } from "../db/schema";
import { newId } from "../db/id";
import { rateLimit } from "../rate-limit/middleware";
import { router } from "../trpc/init";
import { sessionProcedure } from "../trpc/procedures";
import { logger } from "./server";

export const loggingRouter = router({
  /**
   * Stores one frontend operational event. The actor is the session user, never input. Returns
   * `false` (without throwing) for an envelope outside the contract limits or when the write fails,
   * so fire-and-forget callers need no error handling; over-limit callers get `TOO_MANY_REQUESTS`.
   */
  ingest: sessionProcedure
    .use(rateLimit("logIngest", ({ ctx }) => ctx.identity.id))
    .input(loggingEnvelopeSchema)
    .output(z.boolean())
    .mutation(async ({ ctx, input }) => {
      if (
        input.source !== LOGGING_SOURCES.frontend ||
        input.product !== LOGGING_PRODUCT ||
        !isLoggingEnvelopeWithinLimits(input)
      ) {
        logger.warn("logging.invalid_event");
        return false;
      }

      try {
        await ctx.db.insert(logEvents).values({
          id: newId(),
          actorId: ctx.identity.id,
          version: input.version,
          level: input.level,
          event: input.event,
          message: input.message ?? null,
          source: input.source,
          product: input.product,
          occurredAt: new Date(input.timestamp),
          requestId: input.correlation?.requestId ?? null,
          traceId: input.correlation?.traceId ?? null,
          correlationSessionId: input.correlation?.sessionId ?? null,
          metadata: input.metadata ?? null,
        });
        return true;
      } catch {
        logger.error("logging.ingestion_failed");
        return false;
      }
    }),
});
