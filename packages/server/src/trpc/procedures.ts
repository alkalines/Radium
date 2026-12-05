import { TRPCError } from "@trpc/server";

import { readSession } from "../auth/session";
import { publicProcedure } from "./init";

/**
 * Procedures for a signed-in browser user: a valid Better Auth session cookie on the HTTP request,
 * or on the upgrade request for socket calls. Adds `ctx.identity` and `ctx.session`; throws
 * `UNAUTHORIZED` otherwise. The session is checked on every call: a socket opened while signed in
 * stops serving session procedures once the session is revoked.
 */
export const sessionProcedure = publicProcedure.use(async ({ ctx, next }) => {
  const current = await readSession(ctx.auth, ctx.headers);
  if (!current) throw new TRPCError({ code: "UNAUTHORIZED", message: "Not signed in." });

  return next({ ctx: { identity: current.identity, session: current.session } });
});
