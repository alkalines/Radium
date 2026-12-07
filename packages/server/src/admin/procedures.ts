import { TRPCError } from "@trpc/server";
import { sessionProcedure } from "platform/trpc/procedures";

import { hasInstanceGrant } from "./grants";

/**
 * Instance-admin procedures: a signed-in caller holding a grant row. The grant is re-read on
 * every call (no session or Valkey caching), so revocation applies on the next call — including
 * on already-open sockets, which re-check the session per call. Non-admins get `FORBIDDEN` with
 * no data; the surface's existence is not a secret (the client bundle ships the routes).
 */
export const adminProcedure = sessionProcedure.use(async ({ ctx, next }) => {
  if (!(await hasInstanceGrant(ctx.db, ctx.identity.id))) {
    throw new TRPCError({ code: "FORBIDDEN", message: "Instance admin access required." });
  }

  return next({ ctx: { isInstanceAdmin: true as const } });
});
