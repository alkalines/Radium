import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import { user } from "platform/db/schema/auth";
import { instanceAdmins, type AdminAuditSource } from "platform/db/schema/admin";
import type { Database } from "platform/ports/types";

import { ADMIN_AUDIT_ACTIONS, recordAdminAudit } from "./audit";

/** Whether the user currently holds an instance-admin grant (one row lookup, no caching). */
export async function hasInstanceGrant(db: Database, userId: string): Promise<boolean> {
  const [grant] = await db
    .select({ userId: instanceAdmins.userId })
    .from(instanceAdmins)
    .where(eq(instanceAdmins.userId, userId));
  return grant !== undefined;
}

export interface GrantAdminInput {
  /** User receiving the grant; must exist. */
  targetUserId: string;
  /** Granting admin's user id, or null for the bootstrap CLI. */
  actorId: string | null;
  source: AdminAuditSource;
}

/**
 * Grants instance admin to an existing user and audits it in the same transaction. Refuses
 * unknown users (`NOT_FOUND`) and users who already hold the grant (`PRECONDITION_FAILED`).
 */
export async function grantAdmin(db: Database, input: GrantAdminInput): Promise<void> {
  await db.transaction(async (tx) => {
    const [target] = await tx
      .select({ id: user.id })
      .from(user)
      .where(eq(user.id, input.targetUserId));
    if (!target) {
      throw new TRPCError({ code: "NOT_FOUND", message: "User not found." });
    }

    const inserted = await tx
      .insert(instanceAdmins)
      .values({ userId: input.targetUserId, grantedById: input.actorId })
      .onConflictDoNothing()
      .returning({ userId: instanceAdmins.userId });
    if (inserted.length === 0) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "User is already an instance admin.",
      });
    }

    await recordAdminAudit(tx, {
      actorId: input.actorId,
      action: ADMIN_AUDIT_ACTIONS.granted,
      targetType: "user",
      targetId: input.targetUserId,
      source: input.source,
    });
  });
}

export interface RevokeAdminInput {
  targetUserId: string;
  /** Revoking admin's user id, or null for the operator CLI. */
  actorId: string | null;
  source: AdminAuditSource;
  /**
   * Break-glass only (CLI `--revoke-last-admin`): allow removing the sole remaining grant.
   * The tRPC procedure never sets this, so the API cannot strand the instance without admins.
   */
  allowRevokeLast?: boolean;
}

/**
 * Revokes an instance-admin grant and audits it in the same transaction. All grant rows are
 * locked with `FOR UPDATE` so two concurrent revokes cannot both pass the last-admin check.
 */
export async function revokeAdmin(db: Database, input: RevokeAdminInput): Promise<void> {
  await db.transaction(async (tx) => {
    const grants = await tx
      .select({ userId: instanceAdmins.userId })
      .from(instanceAdmins)
      .for("update");
    if (!grants.some((grant) => grant.userId === input.targetUserId)) {
      throw new TRPCError({ code: "NOT_FOUND", message: "User is not an instance admin." });
    }
    if (grants.length === 1 && input.allowRevokeLast !== true) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "Cannot revoke the last instance admin.",
      });
    }

    await tx.delete(instanceAdmins).where(eq(instanceAdmins.userId, input.targetUserId));
    await recordAdminAudit(tx, {
      actorId: input.actorId,
      action: ADMIN_AUDIT_ACTIONS.revoked,
      targetType: "user",
      targetId: input.targetUserId,
      source: input.source,
    });
  });
}

/**
 * Resolves a CLI identifier (user id or email) to a user id, or null when neither matches.
 * Ids win over emails so an imported Convex id can never be shadowed by an email-shaped string.
 */
export async function resolveUserId(db: Database, identifier: string): Promise<string | null> {
  const [byId] = await db.select({ id: user.id }).from(user).where(eq(user.id, identifier));
  if (byId) return byId.id;

  const [byEmail] = await db.select({ id: user.id }).from(user).where(eq(user.email, identifier));
  return byEmail?.id ?? null;
}
