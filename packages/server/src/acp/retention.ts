import {
  ACP_COMMAND_EXPIRY_MS,
  ACP_COMMAND_RETENTION_MS,
  ACP_INTERACTION_RETENTION_MS,
} from "contracts/acp/contract";
import { and, eq, inArray, lt } from "drizzle-orm";

import { acpCommands, acpInteractions, acpSessions } from "platform/db/schema/acp";
import { chats } from "platform/db/schema/chats";
import type { Database } from "platform/ports/types";

/**
 * Set-based ACP retention (`acp:prune`): finished command receipts after five minutes, commands
 * no Worker claimed within seven days (their Sessions still `starting` fail), and resolved
 * interactions after ten minutes. Frames and warmth expire in Valkey on their own.
 */
export async function pruneAcp(db: Database) {
  const now = Date.now();
  return db.transaction(async (tx) => {
    const finished = await tx
      .delete(acpCommands)
      .where(
        and(
          inArray(acpCommands.status, ["done", "failed"]),
          lt(acpCommands.finishedAt, new Date(now - ACP_COMMAND_RETENTION_MS)),
        ),
      )
      .returning({ id: acpCommands.id });

    const expired = await tx
      .delete(acpCommands)
      .where(
        and(
          eq(acpCommands.status, "pending"),
          lt(acpCommands.createdAt, new Date(now - ACP_COMMAND_EXPIRY_MS)),
        ),
      )
      .returning({
        kind: acpCommands.kind,
        chatId: acpCommands.chatId,
        forkTargetChatId: acpCommands.forkTargetChatId,
      });
    const started = expired.flatMap((command) => {
      if (command.kind === "prompt" && command.chatId) return [command.chatId];
      if (command.kind === "fork" && command.forkTargetChatId) return [command.forkTargetChatId];
      return [];
    });
    if (started.length > 0) {
      const failed = await tx
        .update(acpSessions)
        .set({ status: "failed", updatedAt: new Date(now) })
        .where(and(inArray(acpSessions.chatId, started), eq(acpSessions.status, "starting")))
        .returning({ chatId: acpSessions.chatId });
      if (failed.length > 0) {
        await tx
          .update(chats)
          .set({ interruption: "failed" })
          .where(
            inArray(
              chats.id,
              failed.map((row) => row.chatId),
            ),
          );
      }
    }

    const interactions = await tx
      .delete(acpInteractions)
      .where(
        and(
          inArray(acpInteractions.status, ["resolved", "cancelled"]),
          lt(acpInteractions.resolvedAt, new Date(now - ACP_INTERACTION_RETENTION_MS)),
        ),
      )
      .returning({ id: acpInteractions.id });

    return {
      commands: finished.length,
      expired: expired.length,
      interactions: interactions.length,
    };
  });
}
