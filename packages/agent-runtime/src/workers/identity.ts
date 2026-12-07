import { TRPCError } from "@trpc/server";
import {
  WORKER_CHALLENGE_TTL_MS,
  workerAccessTokenSchema,
  workerChallengeInputSchema,
  workerChallengeSchema,
  workerCompleteInputSchema,
  type WorkerIdentity,
  workerIdentitySchema,
} from "contracts/worker/auth";
import { and, eq, isNull, lte, or, sql } from "drizzle-orm";
import { z } from "zod";

import { newId } from "platform/db/id";
import { workers } from "platform/db/schema/workers";
import { workerEnrollments } from "../db/schema/workers";
import { workspaces } from "platform/db/schema/workspaces";
import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import { takeRateLimit } from "platform/rate-limit/limits";
import { publicProcedure } from "platform/trpc/init";
import {
  normalizeWorkerKey,
  tokenDigest,
  verifyWorkerProof,
  workerAuthUnavailable,
  type WorkerIssuer,
  type WorkerPublicKey,
} from "./issuer";
import { revokeWorkerGatewayKey } from "./gateway";
import { workerAuthDenied } from "./procedures";

/*
 * Machine authentication admission (contracts/worker/auth.ts describes the flow). Challenges are
 * Valkey keys that expire with their 60 s lifetime and are taken with `GETDEL`, so a proof is
 * admitted at most once. Every refusal (unknown selector, wrong key, expired, revoked, replay) is
 * the same `UNAUTHORIZED`, and nothing here logs request material.
 */

/**
 * A stored challenge. `material`/`thumbprint` are the key the proof must verify against: the key
 * being enrolled (`enroll`, `recover`) or the Worker's registered key (`token`). Client-supplied
 * selectors never become authority: `token` challenges copy the key and identity epoch from rows.
 */
type KeyChallenge = {
  kind: "enroll" | "recover";
  workspaceId: string;
  enrollmentId: string;
  requestId: string;
  material: string;
  thumbprint: string;
};

type StoredChallenge =
  | KeyChallenge
  | {
      kind: "token";
      workspaceId: string;
      workerId: string;
      keyId: string;
      identityEpoch: number;
      material: string;
    };

function challengeKey(id: string) {
  return `worker:challenge:${id}`;
}

/**
 * Deletes setup codes that expired unused (or were revoked and expired); completed ones stay as
 * receipts for key-bound recovery. A re-enrollment is unused until a completion stamps its
 * request id (its target Worker is bound from minting). Called by `workers:prune`.
 */
export async function pruneEnrollments(db: Database): Promise<number> {
  const deleted = await db
    .delete(workerEnrollments)
    .where(
      and(
        or(
          and(eq(workerEnrollments.kind, "enroll"), isNull(workerEnrollments.workerId)),
          and(eq(workerEnrollments.kind, "reenroll"), isNull(workerEnrollments.requestId)),
        ),
        lte(workerEnrollments.expiresAt, new Date()),
      ),
    )
    .returning({ id: workerEnrollments.id });
  return deleted.length;
}

/** Stores a one-use challenge for the Worker to sign. */
async function createChallenge(
  deps: { db: Database; kv: Kv },
  input: z.output<typeof workerChallengeInputSchema>,
): Promise<{ challengeId: string; expiresAt: number }> {
  const { db, kv } = deps;
  let stored: StoredChallenge;

  if (input.kind === "token") {
    const [worker] = await db
      .select({
        workspaceId: workers.workspaceId,
        identityEpoch: workers.identityEpoch,
        publicKey: workers.publicKey,
      })
      .from(workers)
      .innerJoin(workspaces, eq(workspaces.id, workers.workspaceId))
      .where(
        and(
          eq(workers.id, input.workerId),
          eq(workers.keyId, input.keyId),
          eq(workers.workspaceId, input.workspaceId),
          eq(workers.status, "active"),
          isNull(workspaces.archivedAt),
        ),
      );
    if (!worker) return workerAuthDenied();
    stored = {
      kind: "token",
      workspaceId: worker.workspaceId,
      workerId: input.workerId,
      keyId: input.keyId,
      identityEpoch: worker.identityEpoch,
      material: worker.publicKey,
    };
  } else {
    let key: WorkerPublicKey;
    try {
      key = await normalizeWorkerKey(input.publicKey);
    } catch {
      return workerAuthDenied();
    }
    const [enrollment] = await db
      .select({ workspaceId: workerEnrollments.workspaceId })
      .from(workerEnrollments)
      .innerJoin(workspaces, eq(workspaces.id, workerEnrollments.workspaceId))
      .where(and(eq(workerEnrollments.id, input.enrollmentId), isNull(workspaces.archivedAt)));
    if (!enrollment) return workerAuthDenied();
    stored = {
      kind: input.kind,
      workspaceId: enrollment.workspaceId,
      enrollmentId: input.enrollmentId,
      requestId: input.requestId,
      ...key,
    };
  }

  const limited = await takeRateLimit(kv, "workerChallenge", stored.workspaceId);
  if (!limited.ok) {
    throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Too many Worker challenges." });
  }
  const challengeId = newId();
  const expiresAt = Date.now() + WORKER_CHALLENGE_TTL_MS;
  await kv.set(challengeKey(challengeId), JSON.stringify(stored), {
    ttlMs: WORKER_CHALLENGE_TTL_MS,
  });
  return { challengeId, expiresAt };
}

/**
 * Rotates an existing Worker's machine key for a proven fresh key, in the caller's transaction
 * (the enrollment row is already locked): new key material and selector, identity epoch bumped
 * so tokens under the old key stop working at once, and the Gateway key revoked (the Worker
 * mints a fresh one through the machine procedures once it is back). The Worker ID — and
 * everything bound to it — is unchanged. A revoked or foreign target, or a key another Worker
 * already owns, refuses without touching the row.
 */
async function rotateReenrolledWorker(
  tx: Database,
  enrollment: typeof workerEnrollments.$inferSelect,
  challenge: KeyChallenge,
): Promise<WorkerIdentity> {
  const targetId = enrollment.workerId;
  if (targetId === null) return workerAuthDenied();
  const [target] = await tx
    .select({ gatewayAccess: workers.gatewayAccess })
    .from(workers)
    .where(
      and(
        eq(workers.id, targetId),
        eq(workers.workspaceId, enrollment.workspaceId),
        eq(workers.status, "active"),
      ),
    )
    .for("update");
  if (!target) return workerAuthDenied();
  // One key registers one Worker, as on the enroll insert below.
  const [conflict] = await tx
    .select({ id: workers.id })
    .from(workers)
    .where(eq(workers.thumbprint, challenge.thumbprint));
  if (conflict && conflict.id !== targetId) return workerAuthDenied();

  const keyId = newId();
  await revokeWorkerGatewayKey(tx, targetId);
  const [rotated] = await tx
    .update(workers)
    .set({
      keyId,
      publicKey: challenge.material,
      thumbprint: challenge.thumbprint,
      // Concurrent revokes/rotations cannot lose an increment.
      identityEpoch: sql`${workers.identityEpoch} + 1`,
      gatewayKeyId: null,
      gatewayAccess: target.gatewayAccess === "off" ? "off" : "pending",
    })
    .where(eq(workers.id, targetId))
    .returning({ identityEpoch: workers.identityEpoch });
  if (!rotated) return workerAuthDenied();

  await tx
    .update(workerEnrollments)
    .set({ requestId: challenge.requestId })
    .where(eq(workerEnrollments.id, enrollment.id));
  return {
    workerId: targetId,
    keyId,
    workspaceId: enrollment.workspaceId,
    identityEpoch: rotated.identityEpoch,
  };
}

/**
 * Completes an enrollment for a proven key: creates the Worker and records it on the enrollment,
 * or, for a re-enrollment, rotates the pre-bound Worker's key (see {@link rotateReenrolledWorker}).
 * Retries with the same request id and key return the same identity; anything else after
 * completion is refused. The enrollment row lock serializes concurrent completions.
 */
async function completeEnrollment(
  db: Database,
  challenge: KeyChallenge,
  tokenHash: string,
): Promise<WorkerIdentity> {
  return db.transaction(async (tx) => {
    const [enrollment] = await tx
      .select()
      .from(workerEnrollments)
      .where(
        and(
          eq(workerEnrollments.id, challenge.enrollmentId),
          eq(workerEnrollments.workspaceId, challenge.workspaceId),
          eq(workerEnrollments.tokenHash, tokenHash),
        ),
      )
      .for("update");
    if (!enrollment || enrollment.revoked) return workerAuthDenied();

    // A stamped request id is the completed marker for both kinds (a re-enrollment carries its
    // target Worker before completion), so recovery runs first and stays idempotent after a
    // rotation, ahead of the expiry check that guards only the not-yet-completed path.
    if (enrollment.requestId !== null) {
      if (enrollment.requestId !== challenge.requestId || enrollment.workerId === null) {
        return workerAuthDenied();
      }
      return recoveredIdentity(tx, enrollment.workerId, challenge.thumbprint);
    }
    if (enrollment.expiresAt.getTime() <= Date.now()) return workerAuthDenied();

    if (enrollment.kind === "reenroll") {
      return rotateReenrolledWorker(tx, enrollment, challenge);
    }

    const workerId = newId();
    const keyId = newId();
    const inserted = await tx
      .insert(workers)
      .values({
        id: workerId,
        workspaceId: enrollment.workspaceId,
        name: enrollment.name,
        status: "active",
        keyId,
        publicKey: challenge.material,
        thumbprint: challenge.thumbprint,
      })
      // One key registers one Worker.
      .onConflictDoNothing({ target: workers.thumbprint })
      .returning({ id: workers.id });
    if (inserted.length === 0) return workerAuthDenied();

    await tx
      .update(workerEnrollments)
      .set({ workerId, requestId: challenge.requestId })
      .where(eq(workerEnrollments.id, enrollment.id));
    return { workerId, keyId, workspaceId: enrollment.workspaceId, identityEpoch: 1 };
  });
}

/** The active identity an enrollment produced, only for its original key. */
async function recoveredIdentity(
  db: Database,
  workerId: string,
  thumbprint: string,
): Promise<WorkerIdentity> {
  const [worker] = await db
    .select({
      workerId: workers.id,
      keyId: workers.keyId,
      workspaceId: workers.workspaceId,
      identityEpoch: workers.identityEpoch,
    })
    .from(workers)
    .where(
      and(
        eq(workers.id, workerId),
        eq(workers.thumbprint, thumbprint),
        eq(workers.status, "active"),
      ),
    );
  return worker ?? workerAuthDenied();
}

/** Admits a verified proof against current rows; see {@link workerAuthProcedures}. */
async function admit(
  deps: { db: Database; issuer: WorkerIssuer },
  challenge: StoredChallenge,
  token: string | undefined,
): Promise<WorkerIdentity | { token: string; expiresAt: number }> {
  const { db } = deps;
  const [workspace] = await db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(and(eq(workspaces.id, challenge.workspaceId), isNull(workspaces.archivedAt)));
  if (!workspace) return workerAuthDenied();

  if (challenge.kind === "token") {
    // The revocation version and key are re-read: a revoke after the challenge was issued wins.
    const [worker] = await db
      .select({ id: workers.id })
      .from(workers)
      .where(
        and(
          eq(workers.id, challenge.workerId),
          eq(workers.keyId, challenge.keyId),
          eq(workers.identityEpoch, challenge.identityEpoch),
          eq(workers.publicKey, challenge.material),
          eq(workers.status, "active"),
        ),
      );
    if (!worker) return workerAuthDenied();
    return deps.issuer.issue({
      workerId: challenge.workerId,
      keyId: challenge.keyId,
      workspaceId: challenge.workspaceId,
      identityEpoch: challenge.identityEpoch,
    });
  }

  if (challenge.kind === "recover") {
    // Recovery proves the original key, not the (possibly expired) setup token.
    const [enrollment] = await db
      .select({ workerId: workerEnrollments.workerId })
      .from(workerEnrollments)
      .where(
        and(
          eq(workerEnrollments.id, challenge.enrollmentId),
          eq(workerEnrollments.workspaceId, challenge.workspaceId),
        ),
      );
    if (!enrollment?.workerId) return workerAuthDenied();
    return recoveredIdentity(db, enrollment.workerId, challenge.thumbprint);
  }

  const tokenHash = token === undefined ? null : await tokenDigest(token);
  if (!tokenHash) return workerAuthDenied();
  return completeEnrollment(db, challenge, tokenHash);
}

/**
 * Public machine-authentication procedures (`worker.auth.*`). They take no session or token: the
 * proof of key possession is the credential. Only `enroll` sends the setup token.
 */
export const workerAuthProcedures = {
  /** Stores a one-use challenge (60 s) for the Worker to sign; see {@link StoredChallenge}. */
  challenge: publicProcedure
    .input(workerChallengeInputSchema)
    .output(workerChallengeSchema)
    .mutation(async ({ ctx, input }) => {
      const issuer = ctx.workerIssuer ?? workerAuthUnavailable();
      const challenge = await createChallenge(ctx, input);
      return { ...challenge, audience: issuer.origin };
    }),

  /**
   * Verifies the Worker's proof over a challenge and admits it once: `enroll` completes the setup
   * code's enrollment (needs its `token`), `recover` returns the identity of a completed one,
   * `token` issues a 5-minute access token. Admission re-reads revocation and archive state, so a
   * revoke after the challenge was issued still wins.
   */
  complete: publicProcedure
    .input(workerCompleteInputSchema)
    .output(z.union([workerAccessTokenSchema, workerIdentitySchema]))
    .mutation(async ({ ctx, input }) => {
      const issuer = ctx.workerIssuer ?? workerAuthUnavailable();
      const raw = await ctx.kv.get(challengeKey(input.challengeId));
      if (!raw) return workerAuthDenied();
      const challenge = JSON.parse(raw) as StoredChallenge;

      // Verified against the key stored with the challenge, never a key from this request.
      if (
        !(await verifyWorkerProof(
          input.proof,
          input.challengeId,
          challenge.material,
          issuer.origin,
        ))
      ) {
        return workerAuthDenied();
      }
      if ((challenge.kind === "enroll") !== (input.token !== undefined)) return workerAuthDenied();
      // Consumed only after the proof verified, so a forged proof cannot burn a Worker's challenge;
      // of two valid completions only one takes it.
      if ((await ctx.kv.command("GETDEL", [challengeKey(input.challengeId)])) === null) {
        return workerAuthDenied();
      }
      return admit({ db: ctx.db, issuer }, challenge, input.token);
    }),
};
