import { TRPCError } from "@trpc/server";
import { workspaceKeysInputSchema } from "contracts/e2ee/keys";
import { MAX_WORKSPACE_MEMBERS, workspaceMemberSchema } from "contracts/workspaces/workspace";
import { and, asc, count, eq } from "drizzle-orm";
import { z } from "zod";

import { user } from "../db/schema/auth";
import { newId } from "../db/id";
import { workspaceMembers, workspaces } from "../db/schema/workspaces";
import { invalidKeys, lockWorkspace } from "../e2ee/policy";
import {
  announceKeyChange,
  clearWorkspaceJoins,
  insertWorkspaceEpoch,
} from "../e2ee/workspace-keys";
import { enqueue, wakeJobRunners } from "../jobs/enqueue";
import { defineJobType } from "../jobs/registry";
import { invalidate } from "../live/invalidations";
import { workspaceAudience } from "./access";
import { ownedWorkspaceProcedure } from "./procedures";

/**
 * Outbox job for a member removal's chatroom reaction: the chatroom domain handles it by
 * dropping the removed member's picked-member rows and flagging their shared chats for
 * rekey. The platform registers only the type and payload schema here (producer side); the
 * handler is registered by the chatroom domain in the host's handlers module. The E2EE
 * reaction (join proofs dropped, next epoch) stays in the removal transaction below: it
 * must commit atomically with losing membership, or the removed member could still read
 * later content until a job ran.
 */
export const WORKSPACE_MEMBER_REMOVED_JOB = "workspace.member-removed";

export const workspaceMemberRemovedPayloadSchema = z.object({
  workspaceId: z.string(),
  userId: z.string(),
});

defineJobType(WORKSPACE_MEMBER_REMOVED_JOB, workspaceMemberRemovedPayloadSchema);

/** Better Auth stores emails lowercased; lookups use the same form. */
const memberEmail = z.string().trim().toLowerCase().min(1).max(320);

function membersKey(workspace: string) {
  return { path: ["workspaces", "members"], input: { workspace } };
}

/**
 * Direct workspace access for existing accounts (no invitation step), managed by the owner. The
 * owner is implicit and never a member row. Member lookups by email tell the owner whether an
 * account exists, as in Convex.
 */
export const memberProcedures = {
  /** The owner, then explicit members in the order they were added. Owner only. */
  members: ownedWorkspaceProcedure.output(z.array(workspaceMemberSchema)).query(async ({ ctx }) => {
    const members = await ctx.db
      .select({ userId: workspaceMembers.userId, email: user.email, name: user.name })
      .from(workspaceMembers)
      .innerJoin(user, eq(user.id, workspaceMembers.userId))
      .where(eq(workspaceMembers.workspaceId, ctx.workspace.id))
      .orderBy(asc(workspaceMembers.createdAt), asc(workspaceMembers.id))
      .limit(MAX_WORKSPACE_MEMBERS);

    return [
      {
        userId: ctx.identity.id,
        email: ctx.identity.email,
        name: ctx.identity.name,
        role: "owner" as const,
      },
      ...members.map((member) => ({ ...member, role: "member" as const })),
    ];
  }),

  /**
   * Gives an existing account access. Idempotent for an existing member. The workspace row is
   * locked while counting so concurrent adds cannot pass the member cap together.
   */
  addMember: ownedWorkspaceProcedure
    .input(z.object({ email: memberEmail }))
    .mutation(async ({ ctx, input }) => {
      const [target] = await ctx.db
        .select({ id: user.id })
        .from(user)
        .where(eq(user.email, input.email))
        .limit(1);
      if (!target) throw new TRPCError({ code: "NOT_FOUND", message: "User not found." });
      if (target.id === ctx.workspace.ownerId) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "The workspace owner is implicit." });
      }

      await ctx.db.transaction(async (tx) => {
        await tx
          .select({ id: workspaces.id })
          .from(workspaces)
          .where(eq(workspaces.id, ctx.workspace.id))
          .for("update");
        const [{ members } = { members: 0 }] = await tx
          .select({ members: count() })
          .from(workspaceMembers)
          .where(eq(workspaceMembers.workspaceId, ctx.workspace.id));
        const added = await tx
          .insert(workspaceMembers)
          .values({ id: newId(), workspaceId: ctx.workspace.id, userId: target.id })
          .onConflictDoNothing()
          .returning({ id: workspaceMembers.id });
        // Checked after the insert so an existing member is a no-op even at the cap.
        if (added.length > 0 && members >= MAX_WORKSPACE_MEMBERS) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Member limit reached." });
        }
      });

      await Promise.all([
        invalidate(ctx.kv, [target.id], [{ path: ["workspaces", "list"] }]),
        invalidate(ctx.kv, [ctx.identity.id], [membersKey(ctx.workspace.id)]),
      ]);
    }),

  /**
   * Revokes a member's access; a non-member is a no-op. A workspace with keys must rotate them in
   * the same transaction (`rotation`: the next epoch, the owner's grants and a roster without the
   * member), so the removed member cannot read later content; a keyless one must not send one.
   * Open invites and join proofs of the old epoch are dropped either way. The chatroom reaction
   * (picked-member rows and rekey flags) is enqueued in the same transaction as
   * {@link WORKSPACE_MEMBER_REMOVED_JOB} for the chatroom domain to handle; workspace access
   * itself ends with the member row, so nothing waits on the job to refuse the removed member.
   */
  removeMember: ownedWorkspaceProcedure
    .input(
      z.object({
        userId: z.string().min(1).max(64),
        rotation: workspaceKeysInputSchema.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (input.userId === ctx.workspace.ownerId) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "The workspace owner is implicit." });
      }

      await ctx.db.transaction(async (tx) => {
        const workspace = await lockWorkspace(tx, ctx.workspace.id);
        if ((workspace.keyEpoch === null) !== (input.rotation === undefined)) invalidKeys();
        await tx
          .delete(workspaceMembers)
          .where(
            and(
              eq(workspaceMembers.workspaceId, workspace.id),
              eq(workspaceMembers.userId, input.userId),
            ),
          );
        await enqueue(tx, {
          type: WORKSPACE_MEMBER_REMOVED_JOB,
          payload: { workspaceId: workspace.id, userId: input.userId },
        });
        await clearWorkspaceJoins(tx, workspace.id);
        if (input.rotation) {
          await insertWorkspaceEpoch(
            tx,
            workspace,
            input.rotation,
            ctx.admitRosterWorkers ?? undefined,
            ctx.secrets,
          );
        }
      });
      await wakeJobRunners(ctx.bus);

      await Promise.all([
        invalidate(ctx.kv, [input.userId], [{ path: ["workspaces"] }]),
        invalidate(ctx.kv, [ctx.identity.id], [membersKey(ctx.workspace.id)]),
        announceKeyChange(
          ctx.db,
          ctx.kv,
          ctx.workspace,
          input.rotation !== undefined,
          ctx.notifyWorkspaceWorkers ?? undefined,
        ),
        // Shared chats and dashboards they were in now ask for a rekey.
        invalidate(ctx.kv, await workspaceAudience(ctx.db, ctx.workspace), [
          { path: ["chats"] },
          { path: ["dashboards"] },
          { path: ["e2ee", "chatKeys"] },
        ]),
      ]);
    }),
};
