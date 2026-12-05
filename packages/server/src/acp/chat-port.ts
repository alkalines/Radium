import { ACP_BUSY_STATUSES } from "contracts/acp/contract";
import { and, eq, inArray, sql } from "drizzle-orm";

import { acpAgents, acpSessions, type AcpSessionRow } from "platform/db/schema/acp";
import type { AcpChatPort, AcpSessionInfo } from "platform/trpc/context";

import { announceAcpChange, findAcpSession, verifyNextBinding } from "./policy";

/**
 * The host adapter for the chatroom package's {@link AcpChatPort}: ACP session facts and binding
 * writes the chatroom needs synchronously, over this domain's policy (`policy.ts`). Chatroom
 * never imports ACP; when the agent-runtime package extracts, this adapter moves with it and the
 * host wires the same object. Lifecycle reactions to a deleted chat are not here: they ride the
 * `chat.deleted` outbox job (see `chat-deleted.ts`).
 */
export function createAcpChatPort(): AcpChatPort {
  return {
    sessionForChat: async (db, chatId) => {
      const row = await findAcpSession(db, chatId);
      return row ? sessionInfo(row) : null;
    },
    sessionsForChats: async (db, chatIds) => {
      if (chatIds.length === 0) return [];
      const rows = await db
        .select({
          chatId: acpSessions.chatId,
          agentId: acpSessions.agentId,
          workerId: acpSessions.workerId,
          status: acpSessions.status,
          name: acpAgents.name,
        })
        .from(acpSessions)
        .leftJoin(
          acpAgents,
          and(
            eq(acpAgents.workspaceId, acpSessions.workspaceId),
            eq(acpAgents.agentId, acpSessions.agentId),
          ),
        )
        .where(inArray(acpSessions.chatId, chatIds));
      return rows.map((row) => ({
        chatId: row.chatId,
        agentId: row.agentId,
        name: row.name ?? row.agentId,
        workerId: row.workerId,
        busy: ACP_BUSY_STATUSES.includes(row.status),
      }));
    },
    verifyAndApplyNextBinding: async (tx, input) => {
      const session = await findAcpSession(tx, input.chatId);
      if (!session) return false;
      const binding = await verifyNextBinding(tx, {
        session,
        chat: input.chat,
        scope: input.scope,
        members: input.members,
        binding: input.binding,
      });
      const [updated] = await tx
        .update(acpSessions)
        .set({ ...binding, updatedAt: new Date() })
        .where(
          and(
            eq(acpSessions.chatId, input.chatId),
            sql`${acpSessions.bindingVersion} is not distinct from ${session.bindingVersion}`,
          ),
        )
        .returning({ chatId: acpSessions.chatId });
      return updated !== undefined;
    },
    markUserTitled: async (tx, chatId) => {
      await tx.update(acpSessions).set({ userTitled: true }).where(eq(acpSessions.chatId, chatId));
    },
    announceChange: (db, kv, chat, workspace) => announceAcpChange(db, kv, chat, workspace),
  };
}

/** The chatroom-facing subset of one session row, with busy derived from its status. */
function sessionInfo(row: AcpSessionRow): AcpSessionInfo {
  return {
    workspaceId: row.workspaceId,
    workerId: row.workerId,
    agentId: row.agentId,
    profile: row.profile,
    agentVersion: row.agentVersion,
    cwd: row.cwd,
    sessionId: row.sessionId,
    busy: ACP_BUSY_STATUSES.includes(row.status),
    bindingVersion: row.bindingVersion,
    bindingScope: row.bindingScope,
    bindingMembers: row.bindingMembers,
    bindingSignerKeyId: row.bindingSignerKeyId,
    bindingSignature: row.bindingSignature,
    sessionProofKind: row.sessionProofKind,
    sessionProofSignerKeyId: row.sessionProofSignerKeyId,
    sessionProofSignature: row.sessionProofSignature,
  };
}
