import { bytesField, keyIdSchema } from "contracts/e2ee/account";
import {
  boxField,
  grantInputSchema,
  type GrantInput,
  INVITE_TTL_MS,
  MAX_KEY_BOX_BYTES,
  positiveIntSchema,
  userIdSchema,
} from "contracts/e2ee/keys";
import { and, eq, gt, inArray, lte, or, sql } from "drizzle-orm";
import { toBase64Url } from "radium-crypto";
import { z } from "zod";

import { toBuffer } from "../db/bytes";
import { newId } from "../db/id";
import { e2eeInvites, e2eeJoinRequests, e2eePhrases, e2eeWorkspaceGrants } from "../db/schema/e2ee";
import { workspaces } from "../db/schema/workspaces";
import type { Database } from "../ports/types";
import { sessionProcedure } from "../trpc/procedures";
import { loadWorkspaceAccess } from "../workspaces/access";
import { ownedWorkspaceProcedure, workspaceProcedure } from "../workspaces/procedures";
import {
  activeIdentity,
  invalidKeys,
  type LockedWorkspace,
  lockWorkspace,
  workspaceUsers,
} from "./policy";
import { announceKeyChange, storeGrants } from "./workspace-keys";

/*
 * Ways a member obtains the current workspace member key (docs/deprecated/E2EE/Keys.md "Joining"): an
 * owner-created invite link, the optional workspace key phrase, or a key request an owner (or a
 * listed member) answers with a grant. Invite and phrase joins store the member's signed
 * self-grant plus a proof (`mac`) only the owner can check later, before endorsing them.
 */

const JOIN_MAC_BYTES = 32;

/**
 * Stores a join: the member's self-grant of the current epoch and their proof, replacing any
 * earlier request of the same identity.
 */
async function join(
  tx: Database,
  workspace: LockedWorkspace,
  input: {
    userId: string;
    keyId: string;
    mac: Uint8Array;
    selfGrant: GrantInput;
    source: "invite" | "phrase";
    sourceId: string;
    ownerSecret: Buffer;
    epoch: number;
  },
): Promise<void> {
  const identity = await activeIdentity(tx, input.userId);
  const grant = input.selfGrant;
  if (
    identity?.keyId !== input.keyId ||
    grant.userId !== input.userId ||
    grant.recipientKeyId !== input.keyId ||
    grant.granterKeyId !== input.keyId ||
    grant.purpose !== "member" ||
    grant.epoch !== input.epoch ||
    input.epoch !== workspace.keyEpoch
  ) {
    invalidKeys();
  }
  await storeGrants(tx, workspace, [grant], input.userId, { allowSelf: true });
  await tx
    .insert(e2eeJoinRequests)
    .values({
      id: newId(),
      workspaceId: workspace.id,
      userId: input.userId,
      keyId: input.keyId,
      source: input.source,
      sourceId: input.sourceId,
      mac: toBuffer(input.mac),
      ownerSecret: input.ownerSecret,
      epoch: input.epoch,
    })
    .onConflictDoUpdate({
      target: [e2eeJoinRequests.workspaceId, e2eeJoinRequests.userId, e2eeJoinRequests.keyId],
      set: {
        source: sql`excluded.source`,
        sourceId: sql`excluded.source_id`,
        mac: sql`excluded.mac`,
        ownerSecret: sql`excluded.owner_secret`,
        epoch: sql`excluded.epoch`,
        createdAt: sql`excluded.created_at`,
      },
    });
}

/** Deletes expired invites (the `e2ee:prune` task); returns how many. */
export async function pruneExpiredInvites(db: Database): Promise<number> {
  const deleted = await db
    .delete(e2eeInvites)
    .where(lte(e2eeInvites.expiresAt, sql`now()`))
    .returning({ id: e2eeInvites.id });
  return deleted.length;
}

/** The owner of the active workspace an invite, phrase or request belongs to, as a SQL filter. */
function ownedBy(userId: string) {
  return sql`(select ${workspaces.id} from ${workspaces} where ${workspaces.ownerId} = ${userId} and ${workspaces.archivedAt} is null)`;
}

export const inviteProcedures = {
  /**
   * Creates a seven-day single-use invite for an existing member, sealed to the current epoch.
   * Replaces that member's earlier invite.
   */
  createInvite: ownedWorkspaceProcedure
    .input(
      z.object({
        inviteId: keyIdSchema,
        invitedUserId: userIdSchema,
        epoch: positiveIntSchema,
        sealed: boxField(MAX_KEY_BOX_BYTES),
        ownerSecret: boxField(MAX_KEY_BOX_BYTES),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await ctx.db.transaction(async (tx) => {
        const workspace = await lockWorkspace(tx, ctx.workspace.id);
        if (
          workspace.keyEpoch === null ||
          input.epoch !== workspace.keyEpoch ||
          input.invitedUserId === workspace.ownerId ||
          !(await workspaceUsers(tx, workspace)).has(input.invitedUserId)
        ) {
          invalidKeys();
        }
        const [taken] = await tx
          .select({ id: e2eeInvites.id })
          .from(e2eeInvites)
          .where(eq(e2eeInvites.inviteId, input.inviteId));
        if (taken) invalidKeys();

        await tx
          .delete(e2eeInvites)
          .where(
            and(
              eq(e2eeInvites.workspaceId, workspace.id),
              or(
                eq(e2eeInvites.invitedUserId, input.invitedUserId),
                lte(e2eeInvites.expiresAt, sql`now()`),
              ),
            ),
          );
        await tx.insert(e2eeInvites).values({
          id: newId(),
          workspaceId: workspace.id,
          inviteId: input.inviteId,
          invitedUserId: input.invitedUserId,
          epoch: input.epoch,
          sealed: toBuffer(input.sealed),
          ownerSecret: toBuffer(input.ownerSecret),
          createdBy: workspace.ownerId,
          expiresAt: new Date(Date.now() + INVITE_TTL_MS),
        });
      });
      await announceKeyChange(
        ctx.db,
        ctx.kv,
        ctx.workspace,
        false,
        ctx.notifyWorkspaceWorkers ?? undefined,
      );
    }),

  /**
   * An unexpired invite, only for the account it was made for while they can access the workspace
   * and it is still on the invite's epoch; `null` otherwise.
   */
  getInvite: sessionProcedure
    .input(z.object({ inviteId: keyIdSchema }))
    .output(
      z
        .object({
          workspace: z.string(),
          epoch: z.number(),
          sealed: z.string(),
          expiresAt: z.number(),
          ownerId: z.string(),
        })
        .nullable(),
    )
    .query(async ({ ctx, input }) => {
      const [invite] = await ctx.db
        .select()
        .from(e2eeInvites)
        .where(
          and(
            eq(e2eeInvites.inviteId, input.inviteId),
            eq(e2eeInvites.invitedUserId, ctx.identity.id),
            gt(e2eeInvites.expiresAt, sql`now()`),
          ),
        );
      if (!invite) return null;
      const workspace = await loadWorkspaceAccess(ctx.db, {
        workspace: invite.workspaceId,
        userId: ctx.identity.id,
      });
      if (!workspace || workspace.keyEpoch !== invite.epoch) return null;
      return {
        workspace: invite.workspaceId,
        epoch: invite.epoch,
        sealed: toBase64Url(invite.sealed),
        expiresAt: invite.expiresAt.getTime(),
        ownerId: workspace.ownerId,
      };
    }),

  /** Consumes an invite once, storing the recipient's signed self-grant and join proof. */
  acceptInvite: sessionProcedure
    .input(
      z.object({
        inviteId: keyIdSchema,
        keyId: keyIdSchema,
        mac: bytesField(JOIN_MAC_BYTES),
        selfGrant: grantInputSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const workspaceId = await ctx.db.transaction(async (tx) => {
        const [invite] = await tx
          .select()
          .from(e2eeInvites)
          .where(
            and(
              eq(e2eeInvites.inviteId, input.inviteId),
              eq(e2eeInvites.invitedUserId, ctx.identity.id),
              gt(e2eeInvites.expiresAt, sql`now()`),
            ),
          )
          .for("update");
        if (!invite) invalidKeys();
        const access = await loadWorkspaceAccess(tx, {
          workspace: invite.workspaceId,
          userId: ctx.identity.id,
        });
        if (!access) invalidKeys();
        await join(tx, await lockWorkspace(tx, invite.workspaceId), {
          userId: ctx.identity.id,
          keyId: input.keyId,
          mac: input.mac,
          selfGrant: input.selfGrant,
          source: "invite",
          sourceId: invite.inviteId,
          ownerSecret: invite.ownerSecret,
          epoch: invite.epoch,
        });
        await tx.delete(e2eeInvites).where(eq(e2eeInvites.id, invite.id));
        return access;
      });
      await announceKeyChange(
        ctx.db,
        ctx.kv,
        workspaceId,
        false,
        ctx.notifyWorkspaceWorkers ?? undefined,
      );
    }),

  /** Revokes an open invite of a workspace the caller owns; anything else is a no-op. */
  revokeInvite: sessionProcedure
    .input(z.object({ inviteId: keyIdSchema }))
    .mutation(async ({ ctx, input }) => {
      const [revoked] = await ctx.db
        .delete(e2eeInvites)
        .where(
          and(
            eq(e2eeInvites.inviteId, input.inviteId),
            inArray(e2eeInvites.workspaceId, ownedBy(ctx.identity.id)),
          ),
        )
        .returning({ workspaceId: e2eeInvites.workspaceId });
      if (revoked) {
        await announceKeyChange(
          ctx.db,
          ctx.kv,
          {
            id: revoked.workspaceId,
            ownerId: ctx.identity.id,
          },
          false,
          ctx.notifyWorkspaceWorkers ?? undefined,
        );
      }
    }),

  /** Sets (or replaces) the current epoch's key phrase wrapper. */
  setPhrase: ownedWorkspaceProcedure
    .input(
      z.object({
        epoch: positiveIntSchema,
        phraseId: keyIdSchema,
        wrapper: boxField(MAX_KEY_BOX_BYTES),
        ownerSecret: boxField(MAX_KEY_BOX_BYTES),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await ctx.db.transaction(async (tx) => {
        const workspace = await lockWorkspace(tx, ctx.workspace.id);
        if (workspace.keyEpoch === null || input.epoch !== workspace.keyEpoch) invalidKeys();
        const fields = {
          phraseId: input.phraseId,
          wrapper: toBuffer(input.wrapper),
          ownerSecret: toBuffer(input.ownerSecret),
          createdBy: workspace.ownerId,
          createdAt: new Date(),
        };
        await tx
          .insert(e2eePhrases)
          .values({ id: newId(), workspaceId: workspace.id, epoch: input.epoch, ...fields })
          .onConflictDoUpdate({
            target: [e2eePhrases.workspaceId, e2eePhrases.epoch],
            set: fields,
          });
      });
      await announceKeyChange(
        ctx.db,
        ctx.kv,
        ctx.workspace,
        false,
        ctx.notifyWorkspaceWorkers ?? undefined,
      );
    }),

  /** Removes every phrase wrapper of the workspace (grants stay). */
  removePhrase: ownedWorkspaceProcedure.mutation(async ({ ctx }) => {
    await ctx.db.delete(e2eePhrases).where(eq(e2eePhrases.workspaceId, ctx.workspace.id));
    await announceKeyChange(
      ctx.db,
      ctx.kv,
      ctx.workspace,
      false,
      ctx.notifyWorkspaceWorkers ?? undefined,
    );
  }),

  /** Joins with the current phrase: a self-grant and proof the owner verifies before endorsing. */
  acceptPhrase: workspaceProcedure
    .input(
      z.object({
        keyId: keyIdSchema,
        mac: bytesField(JOIN_MAC_BYTES),
        selfGrant: grantInputSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await ctx.db.transaction(async (tx) => {
        const workspace = await lockWorkspace(tx, ctx.workspace.id);
        const [phrase] =
          workspace.keyEpoch === null
            ? []
            : await tx
                .select()
                .from(e2eePhrases)
                .where(
                  and(
                    eq(e2eePhrases.workspaceId, workspace.id),
                    eq(e2eePhrases.epoch, workspace.keyEpoch),
                  ),
                );
        if (!phrase) invalidKeys();
        await join(tx, workspace, {
          userId: ctx.identity.id,
          keyId: input.keyId,
          mac: input.mac,
          selfGrant: input.selfGrant,
          source: "phrase",
          sourceId: phrase.phraseId,
          ownerSecret: phrase.ownerSecret,
          epoch: phrase.epoch,
        });
      });
      await announceKeyChange(
        ctx.db,
        ctx.kv,
        ctx.workspace,
        false,
        ctx.notifyWorkspaceWorkers ?? undefined,
      );
    }),

  /**
   * Asks for a grant of the current member key to the caller's active identity. A no-op when the
   * owner already granted it or the same identity already asked; otherwise replaces the caller's
   * earlier requests.
   */
  requestKeys: workspaceProcedure
    .input(z.object({ keyId: keyIdSchema }))
    .mutation(async ({ ctx, input }) => {
      const me = ctx.identity.id;
      const created = await ctx.db.transaction(async (tx) => {
        const workspace = await lockWorkspace(tx, ctx.workspace.id);
        const identity = await activeIdentity(tx, me);
        if (identity?.keyId !== input.keyId || workspace.keyEpoch === null) invalidKeys();

        const [granted] = await tx
          .select({ id: e2eeWorkspaceGrants.id })
          .from(e2eeWorkspaceGrants)
          .where(
            and(
              eq(e2eeWorkspaceGrants.workspaceId, workspace.id),
              eq(e2eeWorkspaceGrants.userId, me),
              eq(e2eeWorkspaceGrants.epoch, workspace.keyEpoch),
              eq(e2eeWorkspaceGrants.purpose, "member"),
              eq(e2eeWorkspaceGrants.recipientKeyId, input.keyId),
              eq(e2eeWorkspaceGrants.granterUserId, workspace.ownerId),
            ),
          );
        if (granted) return false;
        const mine = and(
          eq(e2eeJoinRequests.workspaceId, workspace.id),
          eq(e2eeJoinRequests.userId, me),
        );
        const [asked] = await tx
          .select({ id: e2eeJoinRequests.id })
          .from(e2eeJoinRequests)
          .where(and(mine, eq(e2eeJoinRequests.keyId, input.keyId)));
        if (asked) return false;

        await tx.delete(e2eeJoinRequests).where(mine);
        await tx.insert(e2eeJoinRequests).values({
          id: newId(),
          workspaceId: workspace.id,
          userId: me,
          keyId: input.keyId,
          source: "request",
        });
        return true;
      });
      if (created)
        await announceKeyChange(
          ctx.db,
          ctx.kv,
          ctx.workspace,
          false,
          ctx.notifyWorkspaceWorkers ?? undefined,
        );
    }),

  /** Denies one join request of a workspace the caller owns (grants stay); otherwise a no-op. */
  dismissJoinRequest: sessionProcedure
    .input(z.object({ requestId: z.string().min(1).max(64) }))
    .mutation(async ({ ctx, input }) => {
      const [dismissed] = await ctx.db
        .delete(e2eeJoinRequests)
        .where(
          and(
            eq(e2eeJoinRequests.id, input.requestId),
            inArray(e2eeJoinRequests.workspaceId, ownedBy(ctx.identity.id)),
          ),
        )
        .returning({ workspaceId: e2eeJoinRequests.workspaceId });
      if (dismissed) {
        await announceKeyChange(
          ctx.db,
          ctx.kv,
          {
            id: dismissed.workspaceId,
            ownerId: ctx.identity.id,
          },
          false,
          ctx.notifyWorkspaceWorkers ?? undefined,
        );
      }
    }),
};
