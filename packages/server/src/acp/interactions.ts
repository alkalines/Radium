import { TRPCError } from "@trpc/server";
import {
  acpInteractionKindSchema,
  acpInteractionStatusSchema,
  acpSealedAnswerInputSchema,
  acpSealedRequestInputSchema,
  acpTokenSchema,
} from "contracts/acp/contract";
import { and, asc, eq, inArray, notExists, sql } from "drizzle-orm";
import { acpAnswerStatement, toBase64Url } from "radium-crypto";
import { z } from "zod";

import { authorizeChat } from "chatroom/chats/access";
import { chatKeyIsStale } from "chatroom/chats/keys";
import { toBuffer } from "platform/db/bytes";
import { newId } from "platform/db/id";
import { acpInteractions, acpSessions } from "platform/db/schema/acp";
import { chats } from "platform/db/schema/chats";
import { workspaces } from "platform/db/schema/workspaces";
import { announceNotification, notifyBestEffort } from "../notifications/notify";
import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import { notifyWorkers } from "../workers/downlink";
import { workerProcedure } from "../workers/procedures";
import { sessionProcedure } from "platform/trpc/procedures";
import { acpChatProcedure, announceAcpChange, machineChat, verifyUserSignature } from "./policy";

/*
 * Blocking agent requests (permissions and elicitations, docs/deprecated/ACP/Interactions.md) answered in
 * Chatroom. The Worker seals each request to the chat key and signs it; the first reader's sealed,
 * signed answer is the durable decision, which only the Worker can open and validate (it reopens
 * an answer it refuses). `pending` → `answered` → `resolved`, or `cancelled`.
 */

/** Open interactions a chat shows or a Worker reads per call. */
const OPEN_INTERACTIONS_MAX = 32;

/** After an interaction changed: its chat's readers refetch it. */
async function announceInteraction(db: Database, kv: Kv, chatId: string) {
  const [found] = await db
    .select({ chat: chats, ownerId: workspaces.ownerId })
    .from(chats)
    .innerJoin(workspaces, eq(workspaces.id, chats.workspaceId))
    .where(eq(chats.id, chatId));
  if (!found) return;
  await announceAcpChange(db, kv, found.chat, {
    id: found.chat.workspaceId,
    ownerId: found.ownerId,
  });
}

/** Browser procedures of the `acp` router for interactions. */
export const acpInteractionProcedures = {
  /** The chat's open requests (pending and answered but not yet relayed), oldest first. */
  interactions: acpChatProcedure
    .output(
      z.array(
        z.object({
          id: z.string(),
          kind: acpInteractionKindSchema,
          requestKey: z.string(),
          sealed: z.object({ epoch: z.number(), box: z.string(), signature: z.string() }),
          status: acpInteractionStatusSchema,
          createdAt: z.number(),
        }),
      ),
    )
    .query(async ({ ctx }) => {
      const rows = await ctx.db
        .select()
        .from(acpInteractions)
        .where(
          and(
            eq(acpInteractions.chatId, ctx.chat.id),
            inArray(acpInteractions.status, ["pending", "answered"]),
          ),
        )
        .orderBy(asc(acpInteractions.createdAt), asc(acpInteractions.id))
        .limit(OPEN_INTERACTIONS_MAX * 2);
      return rows.map((row) => ({
        id: row.id,
        kind: row.kind,
        requestKey: row.requestKey,
        sealed: {
          epoch: row.sealedRequestEpoch,
          box: toBase64Url(row.sealedRequest),
          signature: toBase64Url(row.requestSignature),
        },
        status: row.status,
        createdAt: row.createdAt.getTime(),
      }));
    }),

  /**
   * Answers a pending request with an answer sealed to the Worker and signed by the caller (any
   * reader of the chat). The first answer wins; later ones get `CONFLICT`. The server cannot judge
   * the sealed content: the Worker reopens an answer it refuses.
   */
  answer: sessionProcedure
    .input(
      z.object({ interactionId: z.string().min(1).max(64), sealed: acpSealedAnswerInputSchema }),
    )
    .mutation(async ({ ctx, input }) => {
      const [row] = await ctx.db
        .select()
        .from(acpInteractions)
        .where(eq(acpInteractions.id, input.interactionId));
      const access = row ? await authorizeChat(ctx.db, row.chatId, ctx.identity.id) : null;
      if (!row || !access) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Request not found." });
      }
      await verifyUserSignature(ctx.db, {
        userId: ctx.identity.id,
        signerKeyId: input.sealed.signerKeyId,
        signature: input.sealed.signature,
        message: acpAnswerStatement({
          workspaceId: row.workspaceId,
          workerId: row.workerId,
          chatId: row.chatId,
          requestKey: row.requestKey,
          answer: input.sealed.answer,
        }),
      });
      const updated = await ctx.db
        .update(acpInteractions)
        .set({
          status: "answered",
          sealedAnswer: toBuffer(input.sealed.answer),
          answerSignature: toBuffer(input.sealed.signature),
          answerSignerKeyId: input.sealed.signerKeyId,
          answeredBy: ctx.identity.id,
          answeredAt: new Date(),
        })
        .where(and(eq(acpInteractions.id, row.id), eq(acpInteractions.status, "pending")))
        .returning({ id: acpInteractions.id });
      if (updated.length === 0) {
        throw new TRPCError({ code: "CONFLICT", message: "This request was already answered." });
      }
      await Promise.all([
        notifyWorkers(ctx.kv, [row.workerId], "acp-answers"),
        announceAcpChange(ctx.db, ctx.kv, access.chat, access.workspace),
      ]);
    }),
};

/** Machine procedures of the `worker.acp` router for interactions. */
export const acpInteractionMachineProcedures = {
  /** Answered requests awaiting delivery to this Worker's agents. */
  answered: workerProcedure
    .output(
      z.array(
        z.object({
          id: z.string(),
          chatId: z.string(),
          requestKey: z.string(),
          sealed: z.object({ answer: z.string(), signature: z.string(), signerKeyId: z.string() }),
        }),
      ),
    )
    .query(async ({ ctx }) => {
      const rows = await ctx.db
        .select()
        .from(acpInteractions)
        .where(
          and(eq(acpInteractions.workerId, ctx.worker.id), eq(acpInteractions.status, "answered")),
        )
        .orderBy(asc(acpInteractions.answeredAt))
        .limit(OPEN_INTERACTIONS_MAX);
      return rows.flatMap((row) =>
        row.sealedAnswer && row.answerSignature && row.answerSignerKeyId
          ? [
              {
                id: row.id,
                chatId: row.chatId,
                requestKey: row.requestKey,
                sealed: {
                  answer: toBase64Url(row.sealedAnswer),
                  signature: toBase64Url(row.answerSignature),
                  signerKeyId: row.answerSignerKeyId,
                },
              },
            ]
          : [],
      );
    }),

  /**
   * Opens a blocking request of a running turn once per `requestKey` (retries return the same
   * id), sealed to the chat's current key, and marks the Session `awaiting`.
   */
  openInteraction: workerProcedure
    .input(
      z.object({
        chatId: z.string().min(1).max(64),
        requestKey: acpTokenSchema(),
        sealed: acpSealedRequestInputSchema,
      }),
    )
    .output(z.object({ interactionId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const { session, chat, workspace } = await machineChat(ctx.db, ctx.worker.id, input.chatId);
      const [existing] = await ctx.db
        .select({ id: acpInteractions.id })
        .from(acpInteractions)
        .where(
          and(
            eq(acpInteractions.chatId, chat.id),
            eq(acpInteractions.requestKey, input.requestKey),
          ),
        );
      if (existing) return { interactionId: existing.id };
      if (session.status !== "running" && session.status !== "awaiting") {
        throw new TRPCError({ code: "CONFLICT", message: "The Session is not running." });
      }
      if (input.sealed.epoch !== chat.keyEpoch || (await chatKeyIsStale(ctx.db, chat, workspace))) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid encrypted content." });
      }

      const opened = await ctx.db.transaction(async (tx) => {
        const [inserted] = await tx
          .insert(acpInteractions)
          .values({
            id: newId(),
            chatId: chat.id,
            workspaceId: workspace.id,
            workerId: ctx.worker.id,
            requestKey: input.requestKey,
            kind: input.sealed.kind,
            sealedRequest: toBuffer(input.sealed.box),
            sealedRequestEpoch: input.sealed.epoch,
            requestSignature: toBuffer(input.sealed.signature),
            status: "pending",
          })
          .onConflictDoNothing()
          .returning({ id: acpInteractions.id });
        if (!inserted) {
          const [raced] = await tx
            .select({ id: acpInteractions.id })
            .from(acpInteractions)
            .where(
              and(
                eq(acpInteractions.chatId, chat.id),
                eq(acpInteractions.requestKey, input.requestKey),
              ),
            );
          return { id: raced!.id, notified: null };
        }
        await tx
          .update(acpSessions)
          .set({ status: "awaiting", updatedAt: new Date() })
          .where(and(eq(acpSessions.chatId, chat.id), eq(acpSessions.status, "running")));
        // Tells the user whose turn waits; best effort, a failure rolls back only its savepoint.
        const notified = session.turnBy
          ? await notifyBestEffort(tx, {
              userId: session.turnBy,
              workspaceId: workspace.id,
              chatId: chat.id,
              kind: input.sealed.kind === "permission" ? "session_approval" : "session_question",
            })
          : null;
        return { id: inserted.id, notified };
      });
      await announceNotification(ctx.kv, opened.notified);
      await announceAcpChange(ctx.db, ctx.kv, chat, workspace);
      return { interactionId: opened.id };
    }),

  /**
   * The agent received the decision (`resolved`) or the request was abandoned (`cancelled`). The
   * Session runs again once no request is open.
   */
  resolveInteraction: workerProcedure
    .input(
      z.object({
        interactionId: z.string().min(1).max(64),
        status: z.enum(["resolved", "cancelled"]),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const chatId = await ctx.db.transaction(async (tx) => {
        const [row] = await tx
          .update(acpInteractions)
          .set({ status: input.status, resolvedAt: new Date() })
          .where(
            and(
              eq(acpInteractions.id, input.interactionId),
              eq(acpInteractions.workerId, ctx.worker.id),
              inArray(acpInteractions.status, ["pending", "answered"]),
            ),
          )
          .returning({ chatId: acpInteractions.chatId });
        if (!row) return null;
        const open = tx
          .select({ one: sql`1` })
          .from(acpInteractions)
          .where(
            and(
              eq(acpInteractions.chatId, row.chatId),
              inArray(acpInteractions.status, ["pending", "answered"]),
            ),
          );
        await tx
          .update(acpSessions)
          .set({ status: "running", updatedAt: new Date() })
          .where(
            and(
              eq(acpSessions.chatId, row.chatId),
              eq(acpSessions.status, "awaiting"),
              notExists(open),
            ),
          );
        return row.chatId;
      });
      if (chatId) await announceInteraction(ctx.db, ctx.kv, chatId);
    }),

  /** Hands an answer the Worker refused (forged, foreign signer, invalid) back to the viewers. */
  reopenInteraction: workerProcedure
    .input(z.object({ interactionId: z.string().min(1).max(64) }))
    .mutation(async ({ ctx, input }) => {
      const [row] = await ctx.db
        .update(acpInteractions)
        .set({
          status: "pending",
          sealedAnswer: null,
          answerSignature: null,
          answerSignerKeyId: null,
          answeredBy: null,
          answeredAt: null,
        })
        .where(
          and(
            eq(acpInteractions.id, input.interactionId),
            eq(acpInteractions.workerId, ctx.worker.id),
            eq(acpInteractions.status, "answered"),
          ),
        )
        .returning({ chatId: acpInteractions.chatId });
      if (row) await announceInteraction(ctx.db, ctx.kv, row.chatId);
    }),
};
