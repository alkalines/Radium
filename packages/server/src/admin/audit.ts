import { newId } from "platform/db/id";
import {
  adminAuditEvents,
  type AdminAuditMetadata,
  type AdminAuditSource,
} from "platform/db/schema/admin";
import type { Database } from "platform/ports/types";

/** A Drizzle transaction, as handed to `db.transaction(async (tx) => ...)` (see `jobs/enqueue`). */
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** Audit actions recorded for admin mutations; the read surface lists them verbatim. */
export const ADMIN_AUDIT_ACTIONS = {
  granted: "admin.granted",
  revoked: "admin.revoked",
  sessionsRevoked: "admin.sessions_revoked",
} as const;

export interface AdminAuditInput {
  /** The admin's user id, or null for operator-CLI actions. */
  actorId: string | null;
  action: string;
  targetType: string;
  targetId: string;
  source: AdminAuditSource;
  /** Ids and counts only — never emails, secrets, content, or error text. */
  metadata?: AdminAuditMetadata;
}

/**
 * Appends one audit row inside the caller's transaction, so the row exists if and only if the
 * mutation it records commits: a failed insert rolls the whole transaction back (fail-closed,
 * unlike best-effort operational logging). Callers pass the mutation's `tx`, never the bare db.
 */
export async function recordAdminAudit(tx: Transaction, input: AdminAuditInput): Promise<void> {
  await tx.insert(adminAuditEvents).values({
    id: newId(),
    actorId: input.actorId,
    action: input.action,
    targetType: input.targetType,
    targetId: input.targetId,
    metadata: input.metadata ?? null,
    source: input.source,
  });
}
