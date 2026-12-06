import { bytesField, keyIdSchema } from "contracts/e2ee/account";
import { boxField, MAX_IDENTITY_LOOKUPS, MAX_SEALED_KEY_BYTES } from "contracts/e2ee/keys";
import { workerIdSchema } from "contracts/worker/chat-tools";
import { WORKER_ENROLLMENT_TTL_MS } from "contracts/worker/auth";
import { and, desc, eq, inArray, lte, ne, sql } from "drizzle-orm";
import {
  ENCRYPTION_PUBLIC_KEY_BYTES,
  equalBytes,
  fingerprint,
  SIGNATURE_BYTES,
  SIGNING_PUBLIC_KEY_BYTES,
  SUITE_1,
  toBase64Url,
  verify,
  workerKeysStatement,
} from "radium-crypto";
import { z } from "zod";

import { toBuffer } from "platform/db/bytes";
import { newId } from "platform/db/id";
import { e2eeIdentities, e2eeRosters, e2eeWorkspaceEpochs } from "platform/db/schema/e2ee";
import { workers } from "platform/db/schema/workers";

import { e2eeWorkerKeys, e2eeWorkerPairings, workerEnrollments } from "../db/schema/workers";
import { invalidKeys, lockWorkspace, workspaceUsers } from "platform/e2ee/policy";
import { invalidate } from "platform/live/invalidations";
import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import { ownedWorkspaceProcedure, workspaceProcedure } from "platform/workspaces/procedures";
import { workerProcedure } from "./procedures";

/*
 * Worker E2EE keys and pairing (docs/deprecated/E2EE/Keys.md "Workers"). The server stores and relays public
 * keys, self-signatures, pairing MACs and the owner's sealed pairing secrets; it never decides
 * trust. The owner's browser verifies a Worker's MAC with the pairing secret and certifies the
 * Worker by listing it in the owner-signed roster. Server-side roster parsing here only gates
 * dispatch as defense in depth; clients and Workers verify the signed roster themselves.
 */

/** A setup or pairing code is usable this long after the owner creates it. */
export const WORKER_PAIRING_TTL_MS = WORKER_ENROLLMENT_TTL_MS;
/**
 * The owner's sealed secret is kept this long after the code expires, so an owner who closed the
 * browser before the Worker published its keys can still certify it at the next unlock.
 */
const WORKER_PAIRING_RETENTION_MS = 7 * 24 * 60 * 60_000;
/** Pending pairing rows per workspace, including retained ones awaiting certification. */
const MAX_WORKER_PAIRINGS = 100;
/** Workers one roster may certify. */
export const MAX_ROSTER_WORKERS = 200;
const PAIRING_MAC_BYTES = 32;

type WorkerKeysRow = typeof e2eeWorkerKeys.$inferSelect;

/** A certified Worker's public keys, for sealing to and verifying the Worker. */
export type CertifiedWorkerKeys = {
  keyId: string;
  encryptionPublicKey: Uint8Array;
  signingPublicKey: Uint8Array;
};

/** Same construction as user fingerprints: both public keys of the Worker's key set. */
function workerFingerprint(keys: WorkerKeysRow): Promise<string> {
  return fingerprint({
    encryptionPublicKey: keys.encryptionPublicKey,
    signingPublicKey: keys.signingPublicKey,
  });
}

const rosterWorkerSchema = z.object({
  workerId: z.string(),
  keyId: z.string(),
  fingerprint: z.string(),
});

const rosterWorkersBodySchema = z.object({
  v: z.number(),
  workers: z.array(rosterWorkerSchema).max(MAX_ROSTER_WORKERS).optional(),
});

/**
 * The Worker entries (workerId → keyId, fingerprint) of a stored roster body. Version 1 bodies
 * certify no Worker. The roster was signature-checked when stored; this is not a trust decision.
 */
function rosterWorkers(
  body: Uint8Array | null,
): Map<string, { keyId: string; fingerprint: string }> {
  const listed = new Map<string, { keyId: string; fingerprint: string }>();
  if (!body) return listed;
  let parsed: z.infer<typeof rosterWorkersBodySchema>;
  try {
    parsed = rosterWorkersBodySchema.parse(JSON.parse(new TextDecoder().decode(body)));
  } catch {
    return invalidKeys();
  }
  if (parsed.v === 1) return listed;
  for (const entry of parsed.workers ?? []) {
    listed.set(entry.workerId, { keyId: entry.keyId, fingerprint: entry.fingerprint });
  }
  return listed;
}

async function latestRosterBody(db: Database, workspaceId: string): Promise<Uint8Array | null> {
  const [roster] = await db
    .select({ body: e2eeRosters.body })
    .from(e2eeRosters)
    .where(eq(e2eeRosters.workspaceId, workspaceId))
    .orderBy(desc(e2eeRosters.version))
    .limit(1);
  return roster?.body ?? null;
}

/**
 * The keys of an active Worker of a keyed workspace, only while the newest roster lists it with the
 * same keyId and the fingerprint of the stored keys; `null` otherwise ("not paired"). Revocation
 * deletes the key row, so a revoked Worker is never returned even before the owner re-signs the
 * roster.
 */
export async function certifiedWorkerKeys(
  db: Database,
  workspace: { id: string; keyEpoch: number | null },
  workerId: string,
): Promise<CertifiedWorkerKeys | null> {
  if (workspace.keyEpoch === null) return null;
  const [keys] = await db
    .select({ keys: e2eeWorkerKeys })
    .from(e2eeWorkerKeys)
    .innerJoin(workers, eq(workers.id, e2eeWorkerKeys.workerId))
    .where(
      and(
        eq(e2eeWorkerKeys.workerId, workerId),
        eq(e2eeWorkerKeys.workspaceId, workspace.id),
        eq(workers.status, "active"),
      ),
    );
  if (!keys) return null;
  const listed = rosterWorkers(await latestRosterBody(db, workspace.id)).get(workerId);
  if (
    !listed ||
    listed.keyId !== keys.keys.keyId ||
    listed.fingerprint !== (await workerFingerprint(keys.keys))
  ) {
    return null;
  }
  return {
    keyId: keys.keys.keyId,
    encryptionPublicKey: keys.keys.encryptionPublicKey,
    signingPublicKey: keys.keys.signingPublicKey,
  };
}

/**
 * Validates the `workers` of a roster being stored (`storeRoster`): each an active Worker of the
 * workspace whose current key row has the listed keyId and the server-computed fingerprint. Pairing
 * secrets of the listed Workers are no longer needed and are deleted in the same transaction.
 */
export async function admitRosterWorkers(
  tx: Database,
  workspaceId: string,
  entries: unknown[],
): Promise<void> {
  const parsed = z.array(rosterWorkerSchema).max(MAX_ROSTER_WORKERS).safeParse(entries);
  if (!parsed.success) return invalidKeys();
  const listed = parsed.data;
  if (new Set(listed.map((entry) => entry.workerId)).size !== listed.length) invalidKeys();
  if (listed.length === 0) return;

  const rows = await tx
    .select({ keys: e2eeWorkerKeys })
    .from(e2eeWorkerKeys)
    .innerJoin(workers, eq(workers.id, e2eeWorkerKeys.workerId))
    .where(
      and(
        eq(e2eeWorkerKeys.workspaceId, workspaceId),
        eq(workers.status, "active"),
        inArray(
          e2eeWorkerKeys.workerId,
          listed.map((entry) => entry.workerId),
        ),
      ),
    );
  const byWorker = new Map(rows.map((row) => [row.keys.workerId, row.keys]));
  for (const entry of listed) {
    const keys = byWorker.get(entry.workerId);
    if (
      !keys ||
      keys.keyId !== entry.keyId ||
      entry.fingerprint !== (await workerFingerprint(keys))
    ) {
      invalidKeys();
    }
  }
  await tx.delete(e2eeWorkerPairings).where(
    and(
      eq(e2eeWorkerPairings.workspaceId, workspaceId),
      inArray(
        e2eeWorkerPairings.pairingId,
        rows.map((row) => row.keys.pairingId),
      ),
    ),
  );
}

/** Revocation: the Worker's keys and pending pairings stop existing with its identity. */
export async function deleteWorkerKeys(tx: Database, workerId: string): Promise<void> {
  await tx.delete(e2eeWorkerKeys).where(eq(e2eeWorkerKeys.workerId, workerId));
  await tx.delete(e2eeWorkerPairings).where(eq(e2eeWorkerPairings.workerId, workerId));
}

/** Deletes pairing secrets past their retention; called by `workers:prune`. */
export async function pruneWorkerPairings(db: Database): Promise<number> {
  const deleted = await db
    .delete(e2eeWorkerPairings)
    .where(
      lte(
        e2eeWorkerPairings.expiresAt,
        sql`now() - make_interval(secs => ${WORKER_PAIRING_RETENTION_MS / 1000})`,
      ),
    )
    .returning({ id: e2eeWorkerPairings.id });
  return deleted.length;
}

/** Query keys the owner's Workers page reads, for invalidations. */
export function workerKeyQueries(workspace: string) {
  return [
    { path: ["e2ee", "workerKeys"], input: { workspace } },
    { path: ["e2ee", "workerPairings"], input: { workspace } },
    { path: ["workers", "list"], input: { workspace } },
  ];
}

/** Tells the workspace's users that Worker keys or pairings changed. Call after commit. */
async function announceWorkerKeys(
  db: Database,
  kv: Kv,
  workspace: { id: string; ownerId: string },
) {
  await invalidate(kv, await workspaceUsers(db, workspace), workerKeyQueries(workspace.id));
}

const workerKeyRowSchema = z.object({
  workerId: z.string(),
  keyId: z.string(),
  suite: z.number(),
  encryptionPublicKey: z.string(),
  signingPublicKey: z.string(),
  selfSignature: z.string(),
  pairingMac: z.string(),
  pairingId: z.string(),
  createdAt: z.number(),
});

/** Browser procedures of the `e2ee` router. */
export const workerKeyProcedures = {
  /**
   * Stores the owner's copy of a new pairing secret (sealed in the browser to the owner's own
   * identity key) for a setup enrollment or an active Worker of a keyed workspace. The code that
   * carries the secret to the Worker is built in the browser and never reaches the server.
   * Returns the code's expiry. Owner only.
   */
  createWorkerPairing: ownedWorkspaceProcedure
    .input(
      z.object({
        pairingId: keyIdSchema,
        sealedSecret: boxField(MAX_SEALED_KEY_BYTES),
        target: z.discriminatedUnion("kind", [
          z.object({ kind: z.literal("enrollment"), enrollmentId: z.string().min(1).max(64) }),
          z.object({ kind: z.literal("worker"), workerId: workerIdSchema }),
        ]),
      }),
    )
    .output(z.object({ expiresAt: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const expiresAt = new Date(Date.now() + WORKER_PAIRING_TTL_MS);
      await ctx.db.transaction(async (tx) => {
        const workspace = await lockWorkspace(tx, ctx.workspace.id);
        if (workspace.keyEpoch === null) invalidKeys();

        const [{ pending } = { pending: 0 }] = await tx
          .select({ pending: sql<number>`count(*)::int` })
          .from(e2eeWorkerPairings)
          .where(eq(e2eeWorkerPairings.workspaceId, workspace.id));
        if (pending >= MAX_WORKER_PAIRINGS) invalidKeys();

        let target: { workerId: string | null; enrollmentId: string | null };
        if (input.target.kind === "enrollment") {
          const [enrollment] = await tx
            .select({ id: workerEnrollments.id })
            .from(workerEnrollments)
            .where(
              and(
                eq(workerEnrollments.id, input.target.enrollmentId),
                eq(workerEnrollments.workspaceId, workspace.id),
              ),
            );
          if (!enrollment) invalidKeys();
          target = { workerId: null, enrollmentId: enrollment.id };
        } else {
          const [worker] = await tx
            .select({ id: workers.id })
            .from(workers)
            .where(
              and(
                eq(workers.id, input.target.workerId),
                eq(workers.workspaceId, workspace.id),
                eq(workers.status, "active"),
              ),
            );
          if (!worker) invalidKeys();
          target = { workerId: worker.id, enrollmentId: null };
        }

        const inserted = await tx
          .insert(e2eeWorkerPairings)
          .values({
            id: newId(),
            workspaceId: workspace.id,
            pairingId: input.pairingId,
            ownerUserId: workspace.ownerId,
            ...target,
            sealedSecret: toBuffer(input.sealedSecret),
            expiresAt,
          })
          .onConflictDoNothing()
          .returning({ id: e2eeWorkerPairings.id });
        if (inserted.length === 0) invalidKeys();
      });
      await announceWorkerKeys(ctx.db, ctx.kv, ctx.workspace);
      return { expiresAt: expiresAt.getTime() };
    }),

  /** The owner's sealed pairing secrets, for certifying Workers that published keys. Owner only. */
  workerPairings: ownedWorkspaceProcedure
    .output(
      z.array(
        z.object({
          pairingId: z.string(),
          workerId: z.string().nullable(),
          sealedSecret: z.string(),
          expiresAt: z.number(),
        }),
      ),
    )
    .query(async ({ ctx }) => {
      // A pairing made by a previous owner key holder is sealed to someone else.
      const rows = await ctx.db
        .select()
        .from(e2eeWorkerPairings)
        .where(
          and(
            eq(e2eeWorkerPairings.workspaceId, ctx.workspace.id),
            eq(e2eeWorkerPairings.ownerUserId, ctx.workspace.ownerId),
          ),
        )
        .limit(MAX_WORKER_PAIRINGS);
      // An enrollment pairing names its Worker once the Worker published keys with it.
      const published = await ctx.db
        .select({ workerId: e2eeWorkerKeys.workerId, pairingId: e2eeWorkerKeys.pairingId })
        .from(e2eeWorkerKeys)
        .where(eq(e2eeWorkerKeys.workspaceId, ctx.workspace.id));
      const workerOf = new Map(published.map((row) => [row.pairingId, row.workerId]));
      return rows.map((row) => ({
        pairingId: row.pairingId,
        workerId: row.workerId ?? workerOf.get(row.pairingId) ?? null,
        sealedSecret: toBase64Url(row.sealedSecret),
        expiresAt: row.expiresAt.getTime(),
      }));
    }),

  /**
   * Public key rows of the workspace's active Workers, for any workspace member. Clients trust a
   * row only when the verified roster lists its keyId and fingerprint and its self-signature
   * verifies.
   */
  workerKeys: workspaceProcedure.output(z.array(workerKeyRowSchema)).query(async ({ ctx }) => {
    const rows = await ctx.db
      .select({ keys: e2eeWorkerKeys })
      .from(e2eeWorkerKeys)
      .innerJoin(workers, eq(workers.id, e2eeWorkerKeys.workerId))
      .where(and(eq(e2eeWorkerKeys.workspaceId, ctx.workspace.id), eq(workers.status, "active")))
      .limit(MAX_ROSTER_WORKERS);
    return rows.map(({ keys }) => ({
      workerId: keys.workerId,
      keyId: keys.keyId,
      suite: keys.suite,
      encryptionPublicKey: toBase64Url(keys.encryptionPublicKey),
      signingPublicKey: toBase64Url(keys.signingPublicKey),
      selfSignature: toBase64Url(keys.selfSignature),
      pairingMac: toBase64Url(keys.pairingMac),
      pairingId: keys.pairingId,
      createdAt: keys.createdAt.getTime(),
    }));
  }),
};

/** Machine procedures of the `worker` router. */
export const workerTrustProcedures = {
  /**
   * Publishes the calling Worker's E2EE key set from a setup or pairing code. The self-signature
   * over `workerKeysStatement` (scope from the verified Worker, never from input) is checked here;
   * the pairing MAC can only be checked by the owner's browser. The pairing must be unexpired and
   * bound to this Worker, directly or through the enrollment that created it. Replaces any previous
   * key set; retrying identical keys is a no-op.
   */
  publishKeys: workerProcedure
    .input(
      z.object({
        pairingId: keyIdSchema,
        keyId: keyIdSchema,
        suite: z.literal(SUITE_1),
        encryptionPublicKey: bytesField(ENCRYPTION_PUBLIC_KEY_BYTES),
        signingPublicKey: bytesField(SIGNING_PUBLIC_KEY_BYTES),
        selfSignature: bytesField(SIGNATURE_BYTES),
        pairingMac: bytesField(PAIRING_MAC_BYTES),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { worker } = ctx;
      const statement = workerKeysStatement({
        workspaceId: worker.workspaceId,
        workerId: worker.id,
        keyId: input.keyId,
        suite: input.suite,
        encryptionPublicKey: input.encryptionPublicKey,
        signingPublicKey: input.signingPublicKey,
      });
      if (!(await verify(input.signingPublicKey, statement, input.selfSignature))) invalidKeys();

      await ctx.db.transaction(async (tx) => {
        await lockWorkspace(tx, worker.workspaceId);
        const [pairing] = await tx
          .select({
            id: e2eeWorkerPairings.id,
            workerId: e2eeWorkerPairings.workerId,
            enrollmentWorkerId: workerEnrollments.workerId,
            expiresAt: e2eeWorkerPairings.expiresAt,
          })
          .from(e2eeWorkerPairings)
          .leftJoin(workerEnrollments, eq(workerEnrollments.id, e2eeWorkerPairings.enrollmentId))
          .where(
            and(
              eq(e2eeWorkerPairings.workspaceId, worker.workspaceId),
              eq(e2eeWorkerPairings.pairingId, input.pairingId),
            ),
          );
        // A setup-code pairing binds to the Worker its enrollment produced.
        const boundTo = pairing?.workerId ?? pairing?.enrollmentWorkerId;
        if (!pairing || pairing.expiresAt.getTime() <= Date.now() || boundTo !== worker.id) {
          invalidKeys();
        }
        if (pairing.workerId === null) {
          await tx
            .update(e2eeWorkerPairings)
            .set({ workerId: worker.id })
            .where(eq(e2eeWorkerPairings.id, pairing.id));
        }

        const [previous] = await tx
          .select()
          .from(e2eeWorkerKeys)
          .where(eq(e2eeWorkerKeys.workerId, worker.id));
        if (previous?.keyId === input.keyId) {
          // A key id names exactly one key set: a retry must carry identical keys and proofs.
          const identical =
            previous.pairingId === input.pairingId &&
            equalBytes(previous.encryptionPublicKey, input.encryptionPublicKey) &&
            equalBytes(previous.signingPublicKey, input.signingPublicKey) &&
            equalBytes(previous.pairingMac, input.pairingMac);
          if (!identical) invalidKeys();
          return;
        }
        const row = {
          workspaceId: worker.workspaceId,
          keyId: input.keyId,
          suite: input.suite,
          encryptionPublicKey: toBuffer(input.encryptionPublicKey),
          signingPublicKey: toBuffer(input.signingPublicKey),
          selfSignature: toBuffer(input.selfSignature),
          pairingMac: toBuffer(input.pairingMac),
          pairingId: input.pairingId,
          createdAt: new Date(),
        };
        await tx
          .insert(e2eeWorkerKeys)
          .values({ workerId: worker.id, ...row })
          .onConflictDoUpdate({ target: e2eeWorkerKeys.workerId, set: row });
      });
      await announceWorkerKeys(ctx.db, ctx.kv, { id: worker.workspaceId, ownerId: worker.ownerId });
    }),

  /**
   * The signed roster and the current (newest) public workspace epoch of the Worker's workspace;
   * Workers seal only to the current epoch. The Worker verifies the roster against its pinned owner
   * and the epoch keys against roster hashes.
   */
  trustState: workerProcedure
    .output(
      z.object({
        roster: z
          .object({
            version: z.number(),
            body: z.string(),
            signature: z.string(),
            signerKeyId: z.string(),
          })
          .nullable(),
        epochs: z.array(
          z.object({
            epoch: z.number(),
            memberKeyId: z.string(),
            memberPublicKey: z.string(),
            ownerKeyId: z.string(),
            ownerPublicKey: z.string(),
          }),
        ),
      }),
    )
    .query(async ({ ctx }) => {
      const workspaceId = ctx.worker.workspaceId;
      const [[roster], epochs] = await Promise.all([
        ctx.db
          .select()
          .from(e2eeRosters)
          .where(eq(e2eeRosters.workspaceId, workspaceId))
          .orderBy(desc(e2eeRosters.version))
          .limit(1),
        ctx.db
          .select()
          .from(e2eeWorkspaceEpochs)
          .where(eq(e2eeWorkspaceEpochs.workspaceId, workspaceId))
          .orderBy(desc(e2eeWorkspaceEpochs.epoch))
          .limit(1),
      ]);
      return {
        roster: roster
          ? {
              version: roster.version,
              body: toBase64Url(roster.body),
              signature: toBase64Url(roster.signature),
              signerKeyId: roster.signerKeyId,
            }
          : null,
        epochs: epochs.map((epoch) => ({
          epoch: epoch.epoch,
          memberKeyId: epoch.memberKeyId,
          memberPublicKey: toBase64Url(epoch.memberPublicKey),
          ownerKeyId: epoch.ownerKeyId,
          ownerPublicKey: toBase64Url(epoch.ownerPublicKey),
        })),
      };
    }),

  /**
   * Public identities by key id, limited to users of the Worker's workspace (others and pending
   * keys resolve to `null`), in input order. The Worker checks self-signatures and roster
   * membership itself.
   */
  identities: workerProcedure
    .input(z.object({ keyIds: z.array(keyIdSchema).max(MAX_IDENTITY_LOOKUPS) }))
    .output(
      z.array(
        z
          .object({
            userId: z.string(),
            keyId: z.string(),
            suite: z.number(),
            encryptionPublicKey: z.string(),
            signingPublicKey: z.string(),
            selfSignature: z.string(),
            status: z.enum(["active", "retired"]),
          })
          .nullable(),
      ),
    )
    .query(async ({ ctx, input }) => {
      if (input.keyIds.length === 0) return [];
      const users = await workspaceUsers(ctx.db, {
        id: ctx.worker.workspaceId,
        ownerId: ctx.worker.ownerId,
      });
      const rows = await ctx.db
        .select()
        .from(e2eeIdentities)
        .where(
          and(
            inArray(e2eeIdentities.keyId, input.keyIds),
            ne(e2eeIdentities.status, "pending"),
            inArray(e2eeIdentities.userId, [...users]),
          ),
        );
      const byKey = new Map(rows.map((row) => [row.keyId, row]));
      return input.keyIds.map((keyId) => {
        const identity = byKey.get(keyId);
        if (!identity || identity.status === "pending") return null;
        return {
          userId: identity.userId,
          keyId,
          suite: identity.suite,
          encryptionPublicKey: toBase64Url(identity.encryptionPublicKey),
          signingPublicKey: toBase64Url(identity.signingPublicKey),
          selfSignature: toBase64Url(identity.selfSignature),
          status: identity.status,
        };
      });
    }),
};
