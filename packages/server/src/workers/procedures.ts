import { TRPCError } from "@trpc/server";
import { and, eq, isNull } from "drizzle-orm";

import { workers } from "platform/db/schema/workers";
import { workspaces } from "platform/db/schema/workspaces";
import type { Database } from "platform/ports/types";
import { publicProcedure } from "platform/trpc/init";
import type { WorkerTokenClaims } from "./issuer";

/**
 * The calling Worker as `workerProcedure` resolved it from current rows. Request-scoped: never
 * cache it across calls (revocation must apply on the next call, invariant 4).
 */
export type WorkerContext = {
  id: string;
  workspaceId: string;
  keyId: string;
  identityEpoch: number;
  name: string;
  ownerId: string;
  /** The workspace's current key epoch (`null`: keyless). */
  keyEpoch: number | null;
};

/** Every Worker authentication failure looks the same to the caller. */
export function workerAuthDenied(): never {
  throw new TRPCError({ code: "UNAUTHORIZED", message: "Worker authentication denied." });
}

/**
 * Resolves verified token claims against current rows in one statement: the Worker must still be
 * active with the token's key and identity epoch, in the token's workspace, which must not be
 * archived. The claims are selectors; this read is the authority.
 */
export async function loadWorkerAuthority(
  db: Database,
  claims: WorkerTokenClaims,
): Promise<WorkerContext | null> {
  const [row] = await db
    .select({
      id: workers.id,
      workspaceId: workers.workspaceId,
      keyId: workers.keyId,
      identityEpoch: workers.identityEpoch,
      name: workers.name,
      ownerId: workspaces.ownerId,
      keyEpoch: workspaces.keyEpoch,
    })
    .from(workers)
    .innerJoin(workspaces, eq(workspaces.id, workers.workspaceId))
    .where(
      and(
        eq(workers.id, claims.workerId),
        eq(workers.workspaceId, claims.workspaceId),
        eq(workers.keyId, claims.keyId),
        eq(workers.identityEpoch, claims.identityEpoch),
        eq(workers.status, "active"),
        isNull(workspaces.archivedAt),
      ),
    )
    .limit(1);
  return row ?? null;
}

/**
 * Procedures for an enrolled, active Worker: its access token as `Authorization: Bearer` over
 * HTTP, or `connectionParams.token` on its socket. Adds `ctx.worker`; throws `UNAUTHORIZED`
 * otherwise. Revocation, a new identity epoch and archiving the workspace apply on the next call
 * even while the token's signature is still valid. Grants identity only: task procedures check
 * assignment on top.
 */
export const workerProcedure = publicProcedure.use(async ({ ctx, next }) => {
  const header = ctx.headers.get("authorization");
  const token = header?.startsWith("Bearer ")
    ? header.slice("Bearer ".length)
    : ctx.connectionParams?.token;
  if (!token || !ctx.workerIssuer) return workerAuthDenied();

  const claims = await ctx.workerIssuer.verify(token);
  const worker = claims ? await loadWorkerAuthority(ctx.db, claims) : null;
  if (!worker) return workerAuthDenied();

  return next({ ctx: { worker } });
});
