import { TRPCError } from "@trpc/server";
import { keyIdSchema } from "contracts/e2ee/account";
import {
  boxField,
  historicalIdentitySchema,
  MAX_IDENTITY_LOOKUPS,
  MAX_TRUST_STORE_BYTES,
  positiveIntSchema,
  publicIdentitySchema,
  userIdSchema,
} from "contracts/e2ee/keys";
import { and, eq, inArray, isNull, ne } from "drizzle-orm";
import { toBase64Url } from "radium-crypto";
import { z } from "zod";

import { toBuffer } from "../db/bytes";
import { user } from "../db/schema/auth";
import { e2eeChatKeys } from "../db/schema/chats";
import { e2eeIdentities, e2eeTrustStores, type E2eeIdentityRow } from "../db/schema/e2ee";
import { workspaceMembers, workspaces } from "../db/schema/workspaces";
import { invalidate } from "../live/invalidations";
import type { Database } from "../ports/types";
import { sessionProcedure } from "../trpc/procedures";
import { activeIdentities, invalidKeys } from "./policy";

/**
 * Of `userIds`, those the caller may look up: themselves and users sharing an active workspace
 * with them (as owner or member). One statement: the caller's active workspaces, then their
 * owners and members among `userIds`.
 */
async function visibleUsers(db: Database, me: string, userIds: string[]): Promise<Set<string>> {
  const visible = new Set(userIds.includes(me) ? [me] : []);
  const others = userIds.filter((id) => id !== me);
  if (others.length === 0) return visible;

  const accessible = db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.ownerId, me))
    .union(
      db
        .select({ id: workspaceMembers.workspaceId })
        .from(workspaceMembers)
        .where(eq(workspaceMembers.userId, me)),
    );
  const active = db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(and(inArray(workspaces.id, accessible), isNull(workspaces.archivedAt)));

  const rows = await db
    .select({ userId: workspaces.ownerId })
    .from(workspaces)
    .where(and(inArray(workspaces.id, active), inArray(workspaces.ownerId, others)))
    .union(
      db
        .select({ userId: workspaceMembers.userId })
        .from(workspaceMembers)
        .where(
          and(
            inArray(workspaceMembers.workspaceId, active),
            inArray(workspaceMembers.userId, others),
          ),
        ),
    );
  for (const row of rows) visible.add(row.userId);
  return visible;
}

/** Refuses the whole lookup when any requested user is outside the caller's directory. */
async function requireVisible(db: Database, me: string, userIds: string[]): Promise<void> {
  const visible = await visibleUsers(db, me, userIds);
  if (userIds.some((id) => !visible.has(id))) invalidKeys();
}

function publicIdentity(row: E2eeIdentityRow) {
  return {
    userId: row.userId,
    keyId: row.keyId,
    suite: row.suite,
    encryptionPublicKey: toBase64Url(row.encryptionPublicKey),
    signingPublicKey: toBase64Url(row.signingPublicKey),
    selfSignature: toBase64Url(row.selfSignature),
  };
}

/**
 * Public keys of identities by key id (active and retired; pending keys never authenticate data),
 * restricted like {@link visibleUsers}. `allowedSigner` is a key id the caller may resolve
 * regardless (the signer of a chat epoch they can read), so a departed creator's historical
 * signatures stay verifiable.
 */
export async function identitiesByKeyId(
  db: Database,
  me: string,
  keyIds: string[],
  allowedSigner?: string,
) {
  const rows =
    keyIds.length === 0
      ? []
      : await db
          .select()
          .from(e2eeIdentities)
          .where(and(inArray(e2eeIdentities.keyId, keyIds), ne(e2eeIdentities.status, "pending")));
  const byKeyId = new Map(rows.map((row) => [row.keyId, row]));
  const visible = await visibleUsers(db, me, [...new Set(rows.map((row) => row.userId))]);
  return keyIds.map((keyId) => {
    const row = byKeyId.get(keyId);
    if (!row) return null;
    if (!visible.has(row.userId) && keyId !== allowedSigner) invalidKeys();
    return {
      ...publicIdentity(row),
      status: row.status === "active" ? ("active" as const) : ("retired" as const),
    };
  });
}

const trustStoreKey = { path: ["e2ee", "getTrustStore"] };

export const directoryProcedures = {
  /** The caller's own trust store envelope (opaque to the server), or `null` before the first pin. */
  getTrustStore: sessionProcedure
    .output(z.object({ version: z.number(), envelope: z.string() }).nullable())
    .query(async ({ ctx }) => {
      const [store] = await ctx.db
        .select({ version: e2eeTrustStores.version, envelope: e2eeTrustStores.envelope })
        .from(e2eeTrustStores)
        .where(eq(e2eeTrustStores.userId, ctx.identity.id));
      return store ? { version: store.version, envelope: toBase64Url(store.envelope) } : null;
    }),

  /**
   * Compare-and-set of the caller's trust store: `version` must be exactly `expectedVersion + 1`
   * and `expectedVersion` the stored version (`null`: none stored), so a stale device cannot
   * overwrite newer trust decisions. A lost race answers `CONFLICT`; the client reloads and
   * retries.
   */
  saveTrustStore: sessionProcedure
    .input(
      z.object({
        expectedVersion: positiveIntSchema.nullable(),
        version: positiveIntSchema,
        envelope: boxField(MAX_TRUST_STORE_BYTES),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (input.version !== (input.expectedVersion ?? 0) + 1) {
        throw new TRPCError({ code: "CONFLICT", message: "Trust store version conflict." });
      }
      const fields = {
        version: input.version,
        envelope: toBuffer(input.envelope),
        updatedAt: new Date(),
      };
      const written =
        input.expectedVersion === null
          ? await ctx.db
              .insert(e2eeTrustStores)
              .values({ userId: ctx.identity.id, ...fields })
              .onConflictDoNothing()
              .returning({ version: e2eeTrustStores.version })
          : await ctx.db
              .update(e2eeTrustStores)
              .set(fields)
              .where(
                and(
                  eq(e2eeTrustStores.userId, ctx.identity.id),
                  eq(e2eeTrustStores.version, input.expectedVersion),
                ),
              )
              .returning({ version: e2eeTrustStores.version });
      if (written.length === 0) {
        throw new TRPCError({ code: "CONFLICT", message: "Trust store version conflict." });
      }
      // The caller's other devices reload their pins.
      await invalidate(ctx.kv, [ctx.identity.id], [trustStoreKey]);
    }),

  /**
   * Public active identities of `userIds` (in order; `null` without keys), restricted to the caller
   * and users sharing an active workspace with them. Clients verify self-signatures and pins.
   */
  identityKeys: sessionProcedure
    .input(z.object({ userIds: z.array(userIdSchema).max(MAX_IDENTITY_LOOKUPS) }))
    .output(z.array(publicIdentitySchema.nullable()))
    .query(async ({ ctx, input }) => {
      await requireVisible(ctx.db, ctx.identity.id, [...new Set(input.userIds)]);
      const identities = await activeIdentities(ctx.db, input.userIds);
      return input.userIds.map((userId) => {
        const identity = identities.get(userId);
        return identity ? publicIdentity(identity) : null;
      });
    }),

  /**
   * Identities by key id (see {@link identitiesByKeyId}), in order; `null` for unknown keys. With
   * `chatEpoch` (an epoch of a chat the caller can read) its signer resolves even when it is no
   * longer in the caller's directory.
   */
  identityKeysByKeyId: sessionProcedure
    .input(
      z.object({
        keyIds: z.array(keyIdSchema).max(MAX_IDENTITY_LOOKUPS),
        chatEpoch: z
          .object({ chatId: z.string().min(1).max(64), epoch: positiveIntSchema })
          .optional(),
      }),
    )
    .output(z.array(historicalIdentitySchema.nullable()))
    .query(async ({ ctx, input }) => {
      let signer: string | undefined;
      if (input.chatEpoch) {
        const { chatId, epoch } = input.chatEpoch;
        // Chat visibility is the chatroom domain's rule, reached through the host-injected
        // `canReadChat` port; without one wired the lookup fails closed.
        if (!(await ctx.canReadChat?.(ctx.db, chatId, ctx.identity.id))) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Chat not found." });
        }
        const [row] = await ctx.db
          .select({ signerKeyId: e2eeChatKeys.signerKeyId })
          .from(e2eeChatKeys)
          .where(and(eq(e2eeChatKeys.chatId, chatId), eq(e2eeChatKeys.epoch, epoch)));
        signer = row?.signerKeyId ?? undefined;
      }
      return identitiesByKeyId(ctx.db, ctx.identity.id, input.keyIds, signer);
    }),

  /**
   * Display names for trust prompts and key status rows, under the same rule as `identityKeys`.
   * Names are labels, never trust anchors; clients still compare fingerprints and safety numbers.
   */
  identityNames: sessionProcedure
    .input(z.object({ userIds: z.array(userIdSchema).max(MAX_IDENTITY_LOOKUPS) }))
    .output(z.array(z.object({ userId: z.string(), name: z.string() })))
    .query(async ({ ctx, input }) => {
      const userIds = [...new Set(input.userIds)];
      await requireVisible(ctx.db, ctx.identity.id, userIds);
      if (userIds.length === 0) return [];
      const rows = await ctx.db
        .select({ userId: user.id, name: user.name })
        .from(user)
        .where(inArray(user.id, userIds));
      return rows;
    }),
};
