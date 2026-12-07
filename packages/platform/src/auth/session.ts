import type { Auth } from "./auth";

/** The signed-in user, as procedures and routes see it. */
export interface Identity {
  id: string;
  email: string;
  name: string;
  image: string | null;
}

/** The Better Auth session behind a request; `expiresAt` is epoch milliseconds. */
export interface SessionInfo {
  id: string;
  expiresAt: number;
}

/**
 * Validates the Better Auth session cookie in `headers` (an HTTP request, or the upgrade request
 * of a WebSocket) and returns who it belongs to, or `null` without a valid session. Reads Valkey
 * first and falls back to Postgres (see `createAuthOptions`). Like any Better Auth session read,
 * it may extend a session older than a day (`session.updateAge`).
 */
export async function readSession(
  auth: Auth,
  headers: Headers,
): Promise<{ identity: Identity; session: SessionInfo } | null> {
  const current = await auth.api.getSession({ headers });
  if (!current) return null;

  return {
    identity: {
      id: current.user.id,
      email: current.user.email,
      name: current.user.name,
      image: current.user.image ?? null,
    },
    session: {
      id: current.session.id,
      expiresAt: current.session.expiresAt.getTime(),
    },
  };
}
