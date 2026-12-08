import { TRPCError } from "@trpc/server";
import {
  ACP_BUSY_STATUSES,
  ACP_CANCELLED,
  acpAgentIdSchema,
  acpBackendSchema,
  acpChatE2eeSchema,
  acpCommandKindSchema,
  acpCommandStatusSchema,
  acpDeletedTargetSchema,
  acpProfileSchema,
  acpSessionStatusSchema,
  acpSignedCommandInputSchema,
  acpWorkerErrorCodeSchema,
} from "contracts/acp/contract";
import { workerIdSchema } from "contracts/worker/chat-tools";
import { and, asc, eq, inArray, like, or } from "drizzle-orm";
import { toBase64Url } from "radium-crypto";
import { z } from "zod";

import type { AcpDeletionInput } from "chatroom/chats/deletion";

import {
  acpAgentSessions,
  acpCommands,
  acpInteractions,
  type AcpSessionRow,
  acpSessions,
} from "../db/schema/acp";
import { chats } from "platform/db/schema/chats";
import { workers } from "platform/db/schema/workers";
import { workspaces } from "platform/db/schema/workspaces";
import { invalidate } from "platform/live/invalidations";
import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import { notifyWorkers } from "../workers/downlink";
import { workerProcedure } from "../workers/procedures";
import { requireActiveWorker } from "../workers/selection";
import { ownedWorkspaceProcedure } from "platform/workspaces/procedures";
import { findWorkerAgent } from "./agents";
import {
  acpChatProcedure,
  announceAcpChange,
  chatE2ee,
  insertCommand,
  requireCertifiedWorker,
  storedBinding,
  storedSessionProof,
  verifySignedCommand,
} from "./policy";
import { isWarm, warmChat } from "./stream";

/*
 * ACP commands (docs/deprecated/ACP/Transport.md "Commands"): browser intent sealed to the Worker and signed
 * by its issuer, stored until the Worker claims it (the sealed payload is erased by the claim).
 * One prompt at a time per Session; the Worker serializes a chat's commands.
 */

/** Pending commands a Worker reads per poll. */
const ASSIGNED_COMMANDS_MAX = 16;

const signedInput = z.object({ signed: acpSignedCommandInputSchema });

/** Commands need a published binding: paired Workers execute nothing for an unbound chat. */
function requireBinding(session: { bindingVersion: number | null }) {
  if (session.bindingVersion === null) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "The Session's creator has not authorized it yet.",
    });
  }
}

function requireNotEnded(session: { status: string }) {
  if (session.status === "ended") {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "This agent Session has ended." });
  }
}

/**
 * Verifies and stores one session-level command of the caller for the chat's Worker, then wakes
 * the Worker. The command's chat is the statement's chat.
 */
async function dispatchSessionCommand(
  ctx: {
    db: Database;
    kv: Kv;
    identity: { id: string };
    session: {
      chatId: string;
      workspaceId: string;
      workerId: string;
      bindingVersion: number | null;
    };
    workspace: { id: string; keyEpoch: number | null };
  },
  kind: "cancel" | "set_config" | "set_mode" | "history",
  signed: z.output<typeof acpSignedCommandInputSchema>,
) {
  const { session } = ctx;
  requireBinding(session);
  await requireCertifiedWorker(ctx.db, ctx.workspace, session.workerId);
  await verifySignedCommand(ctx.db, {
    workspaceId: session.workspaceId,
    workerId: session.workerId,
    chatId: session.chatId,
    kind,
    userId: ctx.identity.id,
    signed,
  });
  const command = await insertCommand(ctx.db, {
    workspaceId: session.workspaceId,
    workerId: session.workerId,
    chatId: session.chatId,
    kind,
    signed,
    byUserId: ctx.identity.id,
  });
  if (command.created) await notifyWorkers(ctx.kv, [session.workerId], "acp-commands");
  return command;
}

/** Browser procedures of the `acp` router for commands. */
export const acpCommandProcedures = {
  /**
   * Sends a prompt (sealed `prompt` command). Admitted only while the Session is idle or failed;
   * the Session is `starting` until the Worker sends it. Warms the Session (the sender watches).
   * A retry with the same `clientId` returns the same command.
   */
  prompt: acpChatProcedure
    .input(signedInput)
    .output(z.object({ commandId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const { session, chat } = ctx;
      const [existing] = await ctx.db
        .select({ id: acpCommands.id, byUserId: acpCommands.byUserId })
        .from(acpCommands)
        .where(
          and(
            eq(acpCommands.workerId, session.workerId),
            eq(acpCommands.clientId, input.signed.clientId),
          ),
        );
      if (existing?.byUserId === ctx.identity.id) return { commandId: existing.id };

      requireNotEnded(session);
      requireBinding(session);
      if (session.profile === "gateway") {
        const [worker] = await ctx.db
          .select({ access: workers.gatewayAccess })
          .from(workers)
          .where(eq(workers.id, session.workerId));
        if (worker?.access !== "active") {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              worker?.access === "pending"
                ? "This Worker's Gateway key is missing. The workspace owner must issue a new key in Settings → Workers."
                : "Gateway access is off on this Worker.",
          });
        }
      }
      await requireCertifiedWorker(ctx.db, ctx.workspace, session.workerId);
      await verifySignedCommand(ctx.db, {
        workspaceId: session.workspaceId,
        workerId: session.workerId,
        chatId: chat.id,
        kind: "prompt",
        userId: ctx.identity.id,
        signed: input.signed,
      });
      // Before writing: a Worker at its warm cap refuses the prompt rather than run it unseen.
      await warmChat(ctx.kv, session);

      const command = await ctx.db.transaction(async (tx) => {
        const [locked] = await tx
          .select({ status: acpSessions.status })
          .from(acpSessions)
          .where(eq(acpSessions.chatId, chat.id))
          .for("update");
        if (!locked || ACP_BUSY_STATUSES.includes(locked.status)) {
          throw new TRPCError({ code: "CONFLICT", message: "The agent is already running." });
        }
        requireNotEnded(locked);
        const inserted = await insertCommand(tx, {
          workspaceId: session.workspaceId,
          workerId: session.workerId,
          chatId: chat.id,
          kind: "prompt",
          signed: input.signed,
          byUserId: ctx.identity.id,
        });
        const now = new Date();
        await tx
          .update(acpSessions)
          .set({
            status: "starting",
            turnBy: ctx.identity.id,
            stopReason: null,
            sealedError: null,
            sealedErrorEpoch: null,
            updatedAt: now,
          })
          .where(eq(acpSessions.chatId, chat.id));
        await tx
          .update(chats)
          .set({ lastInteractionAt: now, interruption: null })
          .where(eq(chats.id, chat.id));
        return inserted;
      });
      await Promise.all([
        notifyWorkers(ctx.kv, [session.workerId], "acp-commands"),
        announceAcpChange(ctx.db, ctx.kv, chat, ctx.workspace, { lists: true }),
      ]);
      return { commandId: command.id };
    }),

  /**
   * Stops the turn. A prompt the Worker has not claimed yet is cancelled here without a command;
   * otherwise the signed `cancel` reaches the agent (once per pending cancel).
   */
  cancel: acpChatProcedure.input(signedInput).mutation(async ({ ctx, input }) => {
    const { session, chat } = ctx;
    const cancelledQueued = await ctx.db.transaction(async (tx) => {
      const [prompt] = await tx
        .update(acpCommands)
        .set({
          status: "failed",
          error: ACP_CANCELLED,
          payload: null,
          signature: null,
          finishedAt: new Date(),
        })
        .where(
          and(
            eq(acpCommands.chatId, chat.id),
            eq(acpCommands.kind, "prompt"),
            eq(acpCommands.status, "pending"),
          ),
        )
        .returning({ id: acpCommands.id });
      if (!prompt) return false;
      const now = new Date();
      await tx
        .update(acpSessions)
        .set({ status: "idle", stopReason: "cancelled", updatedAt: now })
        .where(eq(acpSessions.chatId, chat.id));
      await tx
        .update(chats)
        .set({ lastInteractionAt: now, interruption: "interrupted" })
        .where(eq(chats.id, chat.id));
      return true;
    });
    if (cancelledQueued) {
      await announceAcpChange(ctx.db, ctx.kv, chat, ctx.workspace, { lists: true });
      return;
    }
    if (!ACP_BUSY_STATUSES.includes(session.status)) return;
    const [pending] = await ctx.db
      .select({ id: acpCommands.id })
      .from(acpCommands)
      .where(
        and(
          eq(acpCommands.chatId, chat.id),
          eq(acpCommands.kind, "cancel"),
          eq(acpCommands.status, "pending"),
        ),
      );
    if (!pending) await dispatchSessionCommand(ctx, "cancel", input.signed);
  }),

  /** Changes an agent config option (sealed); before the agent session exists it is a draft choice. */
  setConfig: acpChatProcedure.input(signedInput).mutation(async ({ ctx, input }) => {
    requireNotEnded(ctx.session);
    await dispatchSessionCommand(ctx, "set_config", input.signed);
  }),

  /** Changes the agent's mode (sealed). */
  setMode: acpChatProcedure.input(signedInput).mutation(async ({ ctx, input }) => {
    requireNotEnded(ctx.session);
    await dispatchSessionCommand(ctx, "set_mode", input.signed);
  }),

  /**
   * Asks the Worker for older items of the current warm epoch, as shared `history` frames. Pages
   * are shared by viewers, so a request for a page already asked for (pending or running) is a
   * no-op. The signed `clientId` starts with `history:<chatId>:<epoch>:<before>:`.
   */
  requestHistory: acpChatProcedure
    .input(
      signedInput.extend({
        epoch: z.number().int().positive(),
        before: z.number().int(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { session, chat } = ctx;
      if (session.epoch !== input.epoch || !(await isWarm(ctx.kv, session.workerId, chat.id))) {
        return;
      }
      const page = `history:${chat.id}:${input.epoch}:${input.before}:`;
      if (!input.signed.clientId.startsWith(page)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid history request." });
      }
      const [active] = await ctx.db
        .select({ id: acpCommands.id })
        .from(acpCommands)
        .where(
          and(
            eq(acpCommands.chatId, chat.id),
            eq(acpCommands.kind, "history"),
            inArray(acpCommands.status, ["pending", "claimed"]),
            like(acpCommands.clientId, `${page.replace(/[\\%_]/g, "\\$&")}%`),
          ),
        );
      if (active) return;
      await dispatchSessionCommand(ctx, "history", input.signed);
    }),

  /**
   * Signs in to an agent on a Worker (agent-type auth methods only; terminal methods stay on the
   * machine). Owner only. Poll `command` for the outcome.
   */
  authenticate: ownedWorkspaceProcedure
    .input(
      signedInput.extend({
        worker: workerIdSchema,
        agentId: acpAgentIdSchema,
        methodId: z.string().min(1).max(256),
      }),
    )
    .output(z.object({ commandId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const report = await findWorkerAgent(ctx.db, input.worker, input.agentId);
      if (
        report?.workspaceId !== ctx.workspace.id ||
        !report.authMethods.some(
          (method) => method.id === input.methodId && method.type === "agent",
        )
      ) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "This sign-in is not supported.",
        });
      }
      return dispatchAgentCommand(ctx, "authenticate", input);
    }),

  /** Signs out of an agent on a Worker, when the agent supports it. Owner only. */
  logout: ownedWorkspaceProcedure
    .input(signedInput.extend({ worker: workerIdSchema, agentId: acpAgentIdSchema }))
    .output(z.object({ commandId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const report = await findWorkerAgent(ctx.db, input.worker, input.agentId);
      if (report?.workspaceId !== ctx.workspace.id || !report.capabilities.logout) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "This agent cannot sign out.",
        });
      }
      return dispatchAgentCommand(ctx, "logout", input);
    }),

  /** A command's state, for its issuer only (invalidated when it finishes). */
  command: ownedWorkspaceProcedure
    .input(z.object({ commandId: z.string().min(1).max(64) }))
    .output(
      z
        .object({
          kind: acpCommandKindSchema,
          status: acpCommandStatusSchema,
          error: z.string().nullable(),
        })
        .nullable(),
    )
    .query(async ({ ctx, input }) => {
      const [row] = await ctx.db
        .select({ kind: acpCommands.kind, status: acpCommands.status, error: acpCommands.error })
        .from(acpCommands)
        .where(
          and(
            eq(acpCommands.id, input.commandId),
            eq(acpCommands.workspaceId, ctx.workspace.id),
            eq(acpCommands.byUserId, ctx.identity.id),
          ),
        );
      return row ?? null;
    }),
};

/**
 * The session facts a deletion queues against: the identity fields plus the binding and proof
 * the Worker authorizes the close/delete with. A snapshot (not the row) because the chat — and
 * its session row — is already gone when the `chat.deleted` handler runs.
 */
export type AcpDeletionSession = Pick<
  AcpSessionRow,
  | "workspaceId"
  | "workerId"
  | "agentId"
  | "profile"
  | "backend"
  | "cwd"
  | "sessionId"
  | "bindingVersion"
  | "bindingScope"
  | "bindingMembers"
  | "bindingSignerKeyId"
  | "bindingSignature"
  | "sessionProofKind"
  | "sessionProofSignerKeyId"
  | "sessionProofSignature"
>;

/**
 * Queues the signed `close`/`delete` of a deleted ACP chat's agent session in the caller's
 * transaction, with the binding snapshot the Worker authorizes it against (the chat is gone by
 * then). Nothing is queued for a chat without a bound session, binding or proof: the Worker
 * would refuse it. `delete` also drops the session from the owner's index. Returns the Worker to
 * wake after commit, or `null`. Called by the `chat.deleted` job handler (`chat-deleted.ts`);
 * the request shape is the chatroom deletion input (`chatroom/chats/deletion`).
 */
export async function queueAcpDeletion(
  tx: Database,
  input: {
    chat: { id: string; e2eeId: string; userId: string };
    session: AcpDeletionSession;
    byUserId: string;
    request: AcpDeletionInput;
  },
): Promise<string | null> {
  const { chat, session, request } = input;
  const binding = storedBinding(session);
  const sessionProof = storedSessionProof(session);
  if (!session.sessionId || !binding || !sessionProof) return null;

  const report = await findWorkerAgent(tx, session.workerId, session.agentId);
  const kind = request.deleteInAgent && report?.capabilities.delete ? "delete" : "close";
  await verifySignedCommand(tx, {
    workspaceId: session.workspaceId,
    workerId: session.workerId,
    chatId: chat.id,
    kind,
    userId: input.byUserId,
    signed: request.signed,
  });
  await insertCommand(tx, {
    workspaceId: session.workspaceId,
    workerId: session.workerId,
    chatId: null,
    kind,
    agentId: session.agentId,
    signed: request.signed,
    byUserId: input.byUserId,
    target: {
      chat: chat.id,
      e2eeId: chat.e2eeId,
      creatorUserId: chat.userId,
      agentId: session.agentId,
      profile: session.profile,
      ...(session.backend === "sandbox" ? { backend: session.backend } : {}),
      cwd: session.cwd,
      sessionId: session.sessionId,
      binding,
      sessionProof,
    } satisfies z.input<typeof acpDeletedTargetSchema>,
  });
  if (kind === "delete") {
    await tx
      .delete(acpAgentSessions)
      .where(
        and(
          eq(acpAgentSessions.workerId, session.workerId),
          eq(acpAgentSessions.agentId, session.agentId),
          eq(acpAgentSessions.sessionId, session.sessionId),
        ),
      );
  }
  return session.workerId;
}

/** Stores an owner's agent-level command (statement chat `""`) for one Worker. */
async function dispatchAgentCommand(
  ctx: {
    db: Database;
    kv: Kv;
    identity: { id: string };
    workspace: { id: string; keyEpoch: number | null };
  },
  kind: "authenticate" | "logout",
  input: { worker: string; agentId: string; signed: z.output<typeof acpSignedCommandInputSchema> },
) {
  await requireActiveWorker(ctx.db, ctx.workspace.id, input.worker);
  await requireCertifiedWorker(ctx.db, ctx.workspace, input.worker);
  await verifySignedCommand(ctx.db, {
    workspaceId: ctx.workspace.id,
    workerId: input.worker,
    chatId: "",
    kind,
    userId: ctx.identity.id,
    signed: input.signed,
  });
  const command = await insertCommand(ctx.db, {
    workspaceId: ctx.workspace.id,
    workerId: input.worker,
    chatId: null,
    kind,
    agentId: input.agentId,
    signed: input.signed,
    byUserId: ctx.identity.id,
  });
  if (command.created) await notifyWorkers(ctx.kv, [input.worker], "acp-commands");
  return { commandId: command.id };
}

const sessionBindingSchema = z.object({
  agentId: z.string(),
  profile: acpProfileSchema,
  backend: acpBackendSchema,
  cwd: z.string(),
  sessionId: z.string().nullable(),
  status: acpSessionStatusSchema,
  epoch: z.number(),
  e2ee: acpChatE2eeSchema,
});

const claimSchema = z.object({
  commandId: z.string(),
  kind: acpCommandKindSchema,
  clientId: z.string(),
  signed: z.object({ payload: z.string(), signature: z.string(), signerKeyId: z.string() }),
  chatId: z.string().nullable(),
  by: z.string(),
  session: sessionBindingSchema.nullable(),
  /** `close`/`delete` of a deleted chat: its binding snapshot. */
  target: acpDeletedTargetSchema.nullable(),
  /** `fork`: the new chat the forked session binds to (`null` if it was deleted meanwhile). */
  forkTarget: sessionBindingSchema.extend({ chatId: z.string() }).nullable(),
});

/** The binding facts a Worker needs to act on a chat, or `null` when the chat is gone. */
async function sessionBinding(db: Database, chatId: string) {
  const [found] = await db
    .select({
      session: acpSessions,
      chat: chats,
      workspace: { id: workspaces.id, ownerId: workspaces.ownerId, keyEpoch: workspaces.keyEpoch },
    })
    .from(acpSessions)
    .innerJoin(chats, eq(chats.id, acpSessions.chatId))
    .innerJoin(workspaces, eq(workspaces.id, chats.workspaceId))
    .where(eq(acpSessions.chatId, chatId));
  if (!found) return null;
  const { session, chat, workspace } = found;
  return {
    workerId: session.workerId,
    binding: {
      agentId: session.agentId,
      profile: session.profile,
      backend: session.backend,
      cwd: session.cwd,
      sessionId: session.sessionId,
      status: session.status,
      epoch: session.epoch,
      e2ee: await chatE2ee(db, session, chat, workspace),
    },
  };
}

/** After a command finished: its issuer's `acp.command` query refetches. */
async function announceCommand(kv: Kv, row: { id: string; byUserId: string; workspaceId: string }) {
  await invalidate(
    kv,
    [row.byUserId],
    [{ path: ["acp", "command"], input: { workspace: row.workspaceId, commandId: row.id } }],
  );
}

/** Machine procedures of the `worker.acp` router for commands. */
export const acpCommandMachineProcedures = {
  /** Pending commands of this Worker, oldest first (metadata only). */
  commands: workerProcedure
    .output(
      z.array(
        z.object({
          id: z.string(),
          kind: acpCommandKindSchema,
          chatId: z.string().nullable(),
          createdAt: z.number(),
        }),
      ),
    )
    .query(async ({ ctx }) => {
      const rows = await ctx.db
        .select({
          id: acpCommands.id,
          kind: acpCommands.kind,
          chatId: acpCommands.chatId,
          createdAt: acpCommands.createdAt,
        })
        .from(acpCommands)
        .where(and(eq(acpCommands.workerId, ctx.worker.id), eq(acpCommands.status, "pending")))
        .orderBy(asc(acpCommands.createdAt), asc(acpCommands.id))
        .limit(ASSIGNED_COMMANDS_MAX);
      return rows.map((row) => ({ ...row, createdAt: row.createdAt.getTime() }));
    }),

  /**
   * Claims a pending command once and erases its sealed payload in the same statement that
   * returns it, with the binding facts the Worker verifies the issuer against. `null`: not this
   * Worker's, or already claimed.
   */
  claim: workerProcedure
    .input(z.object({ commandId: z.string().min(1).max(64) }))
    .output(claimSchema.nullable())
    .mutation(async ({ ctx, input }) => {
      const claimed = await ctx.db.transaction(async (tx) => {
        const [row] = await tx
          .select()
          .from(acpCommands)
          .where(
            and(
              eq(acpCommands.id, input.commandId),
              eq(acpCommands.workerId, ctx.worker.id),
              eq(acpCommands.status, "pending"),
            ),
          )
          .for("update");
        if (!row?.payload || !row.signature) return null;
        await tx
          .update(acpCommands)
          .set({ status: "claimed", claimedAt: new Date(), payload: null, signature: null })
          .where(eq(acpCommands.id, row.id));
        return { ...row, payload: row.payload, signature: row.signature };
      });
      if (!claimed) return null;

      const session = claimed.chatId ? await sessionBinding(ctx.db, claimed.chatId) : null;
      const forkTarget = claimed.forkTargetChatId
        ? await sessionBinding(ctx.db, claimed.forkTargetChatId)
        : null;
      const target = claimed.target ? acpDeletedTargetSchema.safeParse(claimed.target) : null;
      return {
        commandId: claimed.id,
        kind: claimed.kind,
        clientId: claimed.clientId,
        signed: {
          payload: toBase64Url(claimed.payload),
          signature: toBase64Url(claimed.signature),
          signerKeyId: claimed.signerKeyId,
        },
        chatId: claimed.chatId,
        by: claimed.byUserId,
        session: session?.workerId === ctx.worker.id ? session.binding : null,
        target: target?.success ? target.data : null,
        forkTarget:
          forkTarget?.workerId === ctx.worker.id && claimed.forkTargetChatId
            ? { chatId: claimed.forkTargetChatId, ...forkTarget.binding }
            : null,
      };
    }),

  /**
   * Terminal receipt of a claimed command. Repeating the same status is a no-op; the error is a
   * fixed code, never free text.
   */
  finish: workerProcedure
    .input(
      z.object({
        commandId: z.string().min(1).max(64),
        status: z.enum(["done", "failed"]),
        error: acpWorkerErrorCodeSchema.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const [updated] = await ctx.db
        .update(acpCommands)
        .set({ status: input.status, error: input.error ?? null, finishedAt: new Date() })
        .where(
          and(
            eq(acpCommands.id, input.commandId),
            eq(acpCommands.workerId, ctx.worker.id),
            eq(acpCommands.status, "claimed"),
          ),
        )
        .returning();
      if (updated) {
        await announceCommand(ctx.kv, updated);
        return;
      }
      const [row] = await ctx.db
        .select({ status: acpCommands.status })
        .from(acpCommands)
        .where(and(eq(acpCommands.id, input.commandId), eq(acpCommands.workerId, ctx.worker.id)));
      // Pruned, or already finished with this status: an acknowledged retry.
      if (!row || row.status === input.status) return;
      throw new TRPCError({ code: "CONFLICT", message: "This command is already closed." });
    }),

  /**
   * Process-start recovery: the outcome of commands claimed before a restart is unknown, so they
   * fail and are never replayed; running turns fail and open interactions are cancelled. Turns the
   * restarted Worker never sent (`starting` with an unclaimed prompt) are left alone.
   */
  recover: workerProcedure.mutation(async ({ ctx }) => {
    const workerId = ctx.worker.id;
    const affected = await ctx.db.transaction(async (tx) => {
      const failed = await tx
        .update(acpCommands)
        .set({ status: "failed", error: "ACP_FAILED", finishedAt: new Date() })
        .where(and(eq(acpCommands.workerId, workerId), eq(acpCommands.status, "claimed")))
        .returning({
          kind: acpCommands.kind,
          chatId: acpCommands.chatId,
          forkTargetChatId: acpCommands.forkTargetChatId,
        });
      const startedChats = failed.flatMap((command) => {
        if (command.kind === "prompt" && command.chatId) return [command.chatId];
        if (command.kind === "fork" && command.forkTargetChatId) return [command.forkTargetChatId];
        return [];
      });
      const now = new Date();
      const sessions = await tx
        .update(acpSessions)
        .set({ status: "failed", sealedError: null, sealedErrorEpoch: null, updatedAt: now })
        .where(
          and(
            eq(acpSessions.workerId, workerId),
            or(
              inArray(acpSessions.status, ["running", "awaiting"]),
              and(eq(acpSessions.status, "starting"), inArray(acpSessions.chatId, startedChats)),
            ),
          ),
        )
        .returning({ chatId: acpSessions.chatId });
      const chatIds = sessions.map((session) => session.chatId);
      if (chatIds.length > 0) {
        await tx
          .update(chats)
          .set({ interruption: "failed", lastInteractionAt: now })
          .where(inArray(chats.id, chatIds));
      }
      const interactions = await tx
        .update(acpInteractions)
        .set({ status: "cancelled", resolvedAt: now })
        .where(
          and(
            eq(acpInteractions.workerId, workerId),
            inArray(acpInteractions.status, ["pending", "answered"]),
          ),
        )
        .returning({ chatId: acpInteractions.chatId });
      return [...new Set([...chatIds, ...interactions.map((row) => row.chatId)])];
    });
    if (affected.length === 0) return;
    const rows = await ctx.db
      .select({
        id: chats.id,
        userId: chats.userId,
        scope: chats.scope,
        workspaceId: chats.workspaceId,
      })
      .from(chats)
      .where(inArray(chats.id, affected));
    const workspace = { id: ctx.worker.workspaceId, ownerId: ctx.worker.ownerId };
    await Promise.all(
      rows.map((chat) => announceAcpChange(ctx.db, ctx.kv, chat, workspace, { lists: true })),
    );
  }),
};
