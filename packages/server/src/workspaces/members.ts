import { TRPCError } from "@trpc/server";
import { MAX_WORKSPACE_MEMBERS, workspaceMemberSchema } from "contracts/workspaces/workspace";
import { and, asc, count, eq } from "drizzle-orm";
import { z } from "zod";

import { user } from "../db/schema/auth";
import { newId } from "../db/id";
import { workspaceMembers, workspaces } from "../db/schema/workspaces";
import { invalidate } from "../live/invalidations";
import { ownedWorkspaceProcedure } from "./procedures";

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
   * Revokes a member's access; a non-member is a no-op. Refused while the workspace has keys:
   * removal must rotate the workspace key so the removed member cannot read later content, and
   * rotation arrives with workspace keys (T7.2). The key epoch is read under the workspace row
   * lock, so keys created concurrently (an `UPDATE` of that row) cannot slip past the check.
   */
  removeMember: ownedWorkspaceProcedure
    .input(z.object({ userId: z.string().min(1).max(64) }))
    .mutation(async ({ ctx, input }) => {
      if (input.userId === ctx.workspace.ownerId) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "The workspace owner is implicit." });
      }

      await ctx.db.transaction(async (tx) => {
        const [locked] = await tx
          .select({ keyEpoch: workspaces.keyEpoch })
          .from(workspaces)
          .where(eq(workspaces.id, ctx.workspace.id))
          .for("update");
        if (locked?.keyEpoch != null) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Removing a member from an encrypted workspace needs a key rotation, which this server does not support yet.",
          });
        }
        await tx
          .delete(workspaceMembers)
          .where(
            and(
              eq(workspaceMembers.workspaceId, ctx.workspace.id),
              eq(workspaceMembers.userId, input.userId),
            ),
          );
      });

      await Promise.all([
        invalidate(ctx.kv, [input.userId], [{ path: ["workspaces"] }]),
        invalidate(ctx.kv, [ctx.identity.id], [membersKey(ctx.workspace.id)]),
      ]);
    }),
};
