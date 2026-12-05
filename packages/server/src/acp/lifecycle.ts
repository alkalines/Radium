import { TRPCError } from "@trpc/server";
import {
  ACP_SEALED_SHORT_BYTES,
  acpHistorySchema,
  acpSealedBoxInputSchema,
  acpSessionStatusSchema,
  acpStopReasonSchema,
  acpTokenSchema,
  acpTurnReportSchema,
  acpTurnUsageSchema,
  acpUsageSchema,
} from "contracts/acp/contract";
import { bytesField } from "contracts/e2ee/account";
import type { SessionNotificationKind } from "contracts/notifications/contract";
import { and, eq, ne, sql } from "drizzle-orm";
import { CAPSULE_BYTES, SIGNATURE_BYTES } from "radium-crypto";
import { z } from "zod";

import type { ChatWorkspace } from "chatroom/chats/access";
import { chatKeyIsStale } from "chatroom/chats/keys";
import { toBuffer } from "platform/db/bytes";
import { acpAgentSessions, type AcpSessionRow, acpSessions } from "platform/db/schema/acp";
import { type ChatRow, chats } from "platform/db/schema/chats";
import { wakeJobRunners } from "platform/jobs/enqueue";
import { announceNotification, notifyBestEffort } from "../notifications/notify";
import type { Database } from "platform/ports/types";
import { recordAcpTurn } from "../usage/acp";
import { workerProcedure } from "../workers/procedures";
import { announceAgentSessions } from "./agent-sessions";
import { announceAcpChange, machineChat } from "./policy";

/*
 * The bound Worker's lifecycle reports (docs/deprecated/ACP/Sessions.md "Status"): status at turn
 * boundaries, usage, the agent session id with its proof, and titles and errors sealed to the
 * chat key. Frames never pass through here.
 */

const sealedShort = acpSealedBoxInputSchema(ACP_SEALED_SHORT_BYTES);

/** A lifecycle patch: present fields replace, `sealedError: null` clears the error. */
const sessionPatchSchema = z.object({
  status: acpSessionStatusSchema.optional(),
  stopReason: acpStopReasonSchema.optional(),
  /** The agent's error sealed to the chat key (AAD `acp_sessions`/e2eeId/epoch/`error`). */
  sealedError: sealedShort.nullable().optional(),
  usage: acpUsageSchema.optional(),
  turnUsage: acpTurnUsageSchema.optional(),
  history: acpHistorySchema.optional(),
  /** The agent session id, bound once, with the Worker's `workerObjectStatement` proof over it. */
  sessionId: acpTokenSchema().optional(),
  sessionProof: bytesField(SIGNATURE_BYTES).optional(),
  /** The agent's title sealed to the chat key (AAD `aisdk_chats`/e2eeId/epoch/`title`). */
  sealedTitle: sealedShort.optional(),
  /** The index title sealed to the owner key, with the Worker's diff tag. */
  indexTitle: sealedShort.extend({ tag: z.string().max(64) }).optional(),
  /** Usage facts of the turn this patch ends; recorded once per prompt command. */
  turn: acpTurnReportSchema.optional(),
});

/** A box sealed by the Worker to the chat's current, not stale, key epoch. */
async function requireChatBox(
  db: Database,
  chat: ChatRow,
  workspace: ChatWorkspace,
  box: { epoch: number; box: Uint8Array },
) {
  if (
    box.epoch !== chat.keyEpoch ||
    box.box.byteLength <= CAPSULE_BYTES ||
    (await chatKeyIsStale(db, chat, workspace))
  ) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid encrypted content." });
  }
}

/** What a status reported at a turn boundary does to the chat row Home lists. */
function chatTransition(
  session: AcpSessionRow,
  status: AcpSessionRow["status"] | undefined,
  stopReason: AcpSessionRow["stopReason"] | undefined,
): Partial<Pick<ChatRow, "interruption" | "lastInteractionAt">> {
  const now = new Date();
  switch (status) {
    case "running":
      return session.status === "running" ? {} : { interruption: null };
    case "idle": {
      const reason = stopReason ?? session.stopReason;
      return {
        lastInteractionAt: now,
        interruption: reason === "cancelled" ? "interrupted" : null,
      };
    }
    case "failed":
      return { lastInteractionAt: now, interruption: "failed" };
    default:
      return {};
  }
}

/**
 * The notification a status reported at a turn boundary deserves for the user who sent the
 * prompt: a turn that ended normally after running (or waiting), or the first failure.
 */
function turnNotification(
  session: AcpSessionRow,
  status: AcpSessionRow["status"] | undefined,
  stopReason: AcpSessionRow["stopReason"] | undefined,
): SessionNotificationKind | undefined {
  if (status === "idle") {
    const reason = stopReason ?? session.stopReason;
    const active = session.status === "running" || session.status === "awaiting";
    return reason === "end_turn" && active ? "session_finished" : undefined;
  }
  return status === "failed" && session.status !== "failed" ? "session_failed" : undefined;
}

/** Machine procedures of the `worker.acp` router for lifecycle reports. */
export const acpLifecycleMachineProcedures = {
  /**
   * Applies a lifecycle patch of a Session this Worker serves. A new session id must come with
   * the Worker's proof and is bound once (`CONFLICT` for another id or one bound elsewhere).
   * Sealed titles and errors must target the chat's current key; a user's rename wins over agent
   * titles. The turn report is recorded once per prompt and never fails the patch.
   */
  updateSession: workerProcedure
    .input(z.object({ chatId: z.string().min(1).max(64), patch: sessionPatchSchema }))
    .mutation(async ({ ctx, input }) => {
      const { session, chat, workspace } = await machineChat(ctx.db, ctx.worker.id, input.chatId);
      const { patch } = input;

      if (patch.sealedError) await requireChatBox(ctx.db, chat, workspace, patch.sealedError);
      if (patch.sealedTitle) await requireChatBox(ctx.db, chat, workspace, patch.sealedTitle);
      if (patch.indexTitle && patch.indexTitle.box.byteLength <= CAPSULE_BYTES) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid encrypted content." });
      }
      const newSessionId =
        patch.sessionId !== undefined && patch.sessionId !== session.sessionId
          ? patch.sessionId
          : null;
      if (newSessionId !== null) {
        if (session.sessionId !== null) {
          throw new TRPCError({ code: "CONFLICT", message: "The Session is already bound." });
        }
        if (!patch.sessionProof) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Missing session proof." });
        }
      }

      const sessionColumns: Partial<typeof acpSessions.$inferInsert> = { updatedAt: new Date() };
      if (patch.status !== undefined) sessionColumns.status = patch.status;
      if (patch.stopReason !== undefined) sessionColumns.stopReason = patch.stopReason;
      if (patch.usage !== undefined) sessionColumns.usage = patch.usage;
      if (patch.turnUsage !== undefined) sessionColumns.turnUsage = patch.turnUsage;
      if (patch.history !== undefined) sessionColumns.history = patch.history;
      if (patch.sealedError !== undefined) {
        sessionColumns.sealedError = patch.sealedError ? toBuffer(patch.sealedError.box) : null;
        sessionColumns.sealedErrorEpoch = patch.sealedError?.epoch ?? null;
      }
      if (newSessionId !== null && patch.sessionProof) {
        sessionColumns.sessionId = newSessionId;
        sessionColumns.sessionProofKind = "worker";
        sessionColumns.sessionProofSignerKeyId = null;
        sessionColumns.sessionProofSignature = toBuffer(patch.sessionProof);
      }

      const chatColumns: Partial<typeof chats.$inferInsert> = chatTransition(
        session,
        patch.status,
        patch.stopReason,
      );
      if (patch.sealedTitle && !session.userTitled) {
        chatColumns.sealedTitle = toBuffer(patch.sealedTitle.box);
        chatColumns.sealedTitleEpoch = patch.sealedTitle.epoch;
      }
      const boundSessionId = newSessionId ?? session.sessionId;
      const indexChanged = boundSessionId !== null && (newSessionId !== null || !!patch.indexTitle);

      const outcome = await ctx.db.transaction(async (tx) => {
        if (newSessionId !== null) {
          // A session id binds one chat per (Worker, agent).
          const [taken] = await tx
            .select({ chatId: acpSessions.chatId })
            .from(acpSessions)
            .where(
              and(
                eq(acpSessions.workerId, session.workerId),
                eq(acpSessions.agentId, session.agentId),
                eq(acpSessions.sessionId, newSessionId),
                ne(acpSessions.chatId, chat.id),
              ),
            );
          if (taken) {
            throw new TRPCError({
              code: "CONFLICT",
              message: "That agent session is bound elsewhere.",
            });
          }
        }
        await tx.update(acpSessions).set(sessionColumns).where(eq(acpSessions.chatId, chat.id));
        if (Object.keys(chatColumns).length > 0) {
          await tx.update(chats).set(chatColumns).where(eq(chats.id, chat.id));
        }
        // Radium's own sessions link themselves into the agent session index.
        if (indexChanged && boundSessionId !== null) {
          const title = patch.indexTitle
            ? {
                sealedTitle: toBuffer(patch.indexTitle.box),
                sealedTitleEpoch: patch.indexTitle.epoch,
                titleTag: patch.indexTitle.tag,
              }
            : {};
          await tx
            .insert(acpAgentSessions)
            .values({
              workerId: session.workerId,
              agentId: session.agentId,
              sessionId: boundSessionId,
              workspaceId: session.workspaceId,
              cwd: session.cwd,
              updatedAt: new Date(),
              chatId: chat.id,
              ...title,
            })
            .onConflictDoUpdate({
              target: [
                acpAgentSessions.workerId,
                acpAgentSessions.agentId,
                acpAgentSessions.sessionId,
              ],
              set: { chatId: sql`excluded.chat_id`, ...title },
            });
        }
        // The alert is best effort: a failure rolls back only its savepoint.
        const kind = session.turnBy
          ? turnNotification(session, patch.status, patch.stopReason)
          : undefined;
        const notified = kind
          ? await notifyBestEffort(tx, {
              userId: session.turnBy!,
              workspaceId: workspace.id,
              chatId: chat.id,
              kind,
            })
          : null;
        const recorded =
          patch.turn && (patch.status === "idle" || patch.status === "failed")
            ? await recordAcpTurn(tx, {
                session,
                report: patch.turn,
                tokens: patch.turnUsage,
                stopReason: patch.stopReason,
              })
            : false;
        return { recorded, notified };
      });

      if (outcome.recorded) await wakeJobRunners(ctx.bus);
      await announceNotification(ctx.kv, outcome.notified);
      if (indexChanged) await announceAgentSessions(ctx.kv, workspace);
      await announceAcpChange(ctx.db, ctx.kv, chat, workspace, {
        lists: Object.keys(chatColumns).length > 0,
      });
    }),
};
