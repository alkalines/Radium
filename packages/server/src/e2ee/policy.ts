import { TRPCError } from "@trpc/server";
import { and, eq, inArray } from "drizzle-orm";

import { e2eeIdentities, type E2eeIdentityRow } from "../db/schema/e2ee";
import { workspaceMembers, workspaces } from "../db/schema/workspaces";
import type { Database } from "../ports/types";

/**
 * Refuses key material without echoing it (Convex `E2EE_KEYS_INVALID`): malformed, unsigned,
 * stale or unauthorized keys all look the same to the caller.
 */
export function invalidKeys(): never {
  throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid encryption keys." });
}

/** The workspace fields key decisions read, as locked for the rest of a transaction. */
export type LockedWorkspace = { id: string; ownerId: string; keyEpoch: number | null };

/**
 * Locks an active workspace's row for the rest of the transaction and returns its current key
 * epoch. Every key write takes this lock first, which serializes them per workspace (Convex got
 * that from OCC) and against member changes, which lock the same row. `FOR NO KEY UPDATE` leaves
 * foreign-key checks of rows referencing the workspace unblocked.
 */
export async function lockWorkspace(tx: Database, id: string): Promise<LockedWorkspace> {
  const [row] = await tx
    .select({ id: workspaces.id, ownerId: workspaces.ownerId, keyEpoch: workspaces.keyEpoch })
    .from(workspaces)
    .where(eq(workspaces.id, id))
    .for("no key update");
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Workspace not found." });
  return row;
}

/** The owner and every explicit member: the users new workspace ciphertext may target. */
export async function workspaceUsers(
  db: Database,
  workspace: { id: string; ownerId: string },
): Promise<Set<string>> {
  const members = await db
    .select({ userId: workspaceMembers.userId })
    .from(workspaceMembers)
    .where(eq(workspaceMembers.workspaceId, workspace.id));
  return new Set([workspace.ownerId, ...members.map((member) => member.userId)]);
}

/** Active identities of `userIds` by user; retired and pending keys never receive new ciphertext. */
export async function activeIdentities(
  db: Database,
  userIds: Iterable<string>,
): Promise<Map<string, E2eeIdentityRow>> {
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return new Map();
  const rows = await db
    .select()
    .from(e2eeIdentities)
    .where(and(inArray(e2eeIdentities.userId, ids), eq(e2eeIdentities.status, "active")));
  return new Map(rows.map((row) => [row.userId, row]));
}

export async function activeIdentity(
  db: Database,
  userId: string,
): Promise<E2eeIdentityRow | undefined> {
  return (await activeIdentities(db, [userId])).get(userId);
}
