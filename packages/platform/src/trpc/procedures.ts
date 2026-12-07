import { TRPCError } from "@trpc/server";

import type { Auth } from "../auth/auth";
import { readSession, type Identity, type SessionInfo } from "../auth/session";
import { publicProcedure } from "./init";

/** Reads the verified session behind request headers; injected so embedders can swap the reader. */
export type SessionReader = (
  auth: Auth,
  headers: Headers,
) => Promise<{ identity: Identity; session: SessionInfo } | null>;

/**
 * Builds the signed-in procedure over `read` (Better Auth session reads by default). The
 * identity comes only from the session `read` validates against `ctx.auth`/`ctx.headers`;
 * sockets re-check on every call.
 */
export function createSessionProcedure(read: SessionReader = readSession) {
  return publicProcedure.use(async ({ ctx, next }) => {
    const current = await read(ctx.auth, ctx.headers);
    if (!current) throw new TRPCError({ code: "UNAUTHORIZED", message: "Not signed in." });

    return next({ ctx: { identity: current.identity, session: current.session } });
  });
}

/**
 * Procedures for a signed-in browser user: a valid Better Auth session cookie on the HTTP request,
 * or on the upgrade request for socket calls. Adds `ctx.identity` and `ctx.session`; throws
 * `UNAUTHORIZED` otherwise. The session is checked on every call: a socket opened while signed in
 * stops serving session procedures once the session is revoked.
 */
export const sessionProcedure = createSessionProcedure();
