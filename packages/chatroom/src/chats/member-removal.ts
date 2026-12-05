import type { Database } from "platform/ports/types";

import { revokeMemberChats } from "./audience";

/**
 * Chatroom's reaction to a workspace member removal, handled here as an outbox job instead of
 * a direct call from the platform's removal transaction (which enqueues
 * `workspace.member-removed` and commits the membership delete and key rotation atomically).
 * The job may run more than once; `revokeMemberChats` is set-based and idempotent, and a
 * second run finds no rows left to change.
 *
 * Registration is the host composition root's job (`jobs/handlers.ts` wires this factory over
 * the process ports); tests wire it over the test ports instead of the process-wide ones.
 */
export function createMemberRemovedHandler(getDb: () => Promise<Database>) {
  return async ({ workspaceId, userId }: { workspaceId: string; userId: string }) => {
    const db = await getDb();
    await db.transaction(async (tx) => {
      await revokeMemberChats(tx, workspaceId, userId);
    });
  };
}
