import { TRPCError } from "@trpc/server";
import {
  ACP_BUSY_STATUSES,
  ACP_FRAMES_PER_APPEND,
  acpAgentCapabilitiesSchema,
  acpAgentDefaultsSchema,
  acpAgentIdSchema,
  acpBackendSchema,
  acpChatE2eeSchema,
  acpChatScopeSchema,
  acpFrameInputSchema,
  acpHistorySchema,
  acpImportProofInputSchema,
  acpProfileSchema,
  acpSessionStatusSchema,
  acpSignedBindingInputSchema,
  acpSignedCommandInputSchema,
  acpStopReasonSchema,
  acpStreamCapsuleInputSchema,
  acpStreamCapsuleSchema,
  acpTurnUsageSchema,
  acpUsageSchema,
} from "contracts/acp/contract";
import { acpGatewayProfileOffered } from "contracts/acp/gateway";
import { MAX_CHAT_MEMBERS } from "contracts/chatroom/chat";
import {
  chatKeysSetupSchema,
  MAX_SEALED_TITLE_BYTES,
  sealedBoxSchema,
} from "contracts/e2ee/chat-keys";
import { userIdSchema } from "contracts/e2ee/keys";
import { workerIdSchema } from "contracts/worker/chat-tools";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { toBase64Url } from "radium-crypto";
import { z } from "zod";

import { authorizeChat } from "chatroom/chats/access";
import { announceChatChange, chatAudience } from "chatroom/chats/audience";
import { chatKeyIsStale } from "chatroom/chats/keys";
import { createInput, insertChat } from "chatroom/chats/router";
import { validateChatBox } from "chatroom/chats/sealing";
import { readSession } from "platform/auth/session";
import { toBuffer } from "platform/db/bytes";
import { acpSessions } from "../db/schema/acp";
import { chats, e2eeChatKeys } from "platform/db/schema/chats";
import { workers } from "platform/db/schema/workers";
import type { Database } from "platform/ports/types";
import { workspaces } from "platform/db/schema/workspaces";
import { notifyWorkers } from "../workers/downlink";
import { lastSeen } from "../workers/presence";
import { workerProcedure } from "../workers/procedures";
import { deriveChatWorkerDirectory, requireActiveWorker } from "../workers/selection";
import { workspaceProcedure } from "platform/workspaces/procedures";
import { findDefinition, findWorkerAgent } from "./agents";
import {
  acpChatProcedure,
  announceAcpChange,
  bindingAudience,
  chatE2ee,
  findAcpSession,
  insertCommand,
  machineChat,
  requireCertifiedWorker,
  storedBinding,
  verifyImportProof,
  verifyNextBinding,
  verifySignedCommand,
} from "./policy";
import {
  acpStream,
  acpStreamInput,
  appendFrames,
  isWarm,
  supersedeEpoch,
  warmChats,
} from "./stream";

/*
 * ACP Sessions (docs/deprecated/ACP/Sessions.md): creating the chat bound to one agent session on one Worker,
 * its creator-signed binding, the metadata viewers read, the frame stream, and the Worker's epoch
 * and frame relay.
 */

/** Refuses a Gateway-profile Session whose Worker cannot reach the Gateway. */
async function requireGatewayProfile(
  db: Database,
  input: { workspaceId: string; workerId: string; agentId: string },
) {
  const definition = await findDefinition(db, input.workspaceId, input.agentId);
  const report = await findWorkerAgent(db, input.workerId, input.agentId);
  if (!definition || !acpGatewayProfileOffered(definition, report?.providers ?? undefined)) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "This agent does not offer a Gateway profile.",
    });
  }
  const [worker] = await db
    .select({ access: workers.gatewayAccess })
    .from(workers)
    .where(eq(workers.id, input.workerId));
  if (worker?.access !== "active") {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "Gateway access is not active on this Worker.",
    });
  }
}

const sessionOutput = z.object({
  chatId: z.string(),
  workspace: z.string(),
  workerId: z.string(),
  agentId: z.string(),
  profile: acpProfileSchema,
  backend: acpBackendSchema,
  agentVersion: z.string(),
  cwd: z.string(),
  sessionId: z.string().nullable(),
  status: acpSessionStatusSchema,
  epoch: z.number(),
  stopReason: acpStopReasonSchema.nullable(),
  /** The agent's error sealed to the chat key (opened by readers). */
  sealedError: z.object({ epoch: z.number(), box: z.string() }).nullable(),
  usage: acpUsageSchema.nullable(),
  turnUsage: acpTurnUsageSchema.nullable(),
  history: acpHistorySchema,
  /** The published audience; `null` until the creator signs one (commands wait for it). */
  binding: z
    .object({ version: z.number(), scope: acpChatScopeSchema, members: z.array(z.string()) })
    .nullable(),
  /** Whether a session id was bound without a proof yet (an opened index entry). */
  needsImportProof: z.boolean(),
  agentName: z.string().nullable(),
  agentIcon: z.string().nullable(),
  capabilities: acpAgentCapabilitiesSchema.nullable(),
  gateway: z.object({ access: z.enum(["off", "pending", "active"]) }).nullable(),
  /** The agent's last advertised config and commands, for draft choices before `session/new`. */
  defaults: acpAgentDefaultsSchema.nullable(),
});

/** Browser procedures of the `acp` router for Sessions. */
export const acpSessionProcedures = {
  /**
   * Creates a chat bound to a brand-new agent session (started by the first prompt). Workspace
   * owner only, with a certified Worker reporting the agent. The directory is derived: the
   * Project's folder on that Worker, else its temp directory. The creator then signs the binding
   * (`publishBinding`) before any command.
   */
  createSession: workspaceProcedure
    .input(
      createInput.pick({ scope: true, members: true, keys: true, project: true }).extend({
        worker: workerIdSchema,
        agentId: acpAgentIdSchema,
        profile: acpProfileSchema.default("native"),
        backend: acpBackendSchema.default("host"),
      }),
    )
    .output(z.object({ chatId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      if (ctx.workspace.role !== "owner") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Only the workspace owner can run agents.",
        });
      }
      const worker = await requireActiveWorker(ctx.db, ctx.workspace.id, input.worker);
      await requireCertifiedWorker(ctx.db, ctx.workspace, worker.id);
      const report = await findWorkerAgent(ctx.db, worker.id, input.agentId);
      if (input.backend === "sandbox") {
        // A sandbox Session needs the definition's signed sandbox block and a Worker whose
        // latest report says its sandbox works for this agent; the host-probe status does not
        // gate it (either backend may work while the other does not).
        const definition = await findDefinition(ctx.db, ctx.workspace.id, input.agentId);
        if (!definition?.sandbox) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "This agent does not define a sandbox backend.",
          });
        }
        if (report?.sandboxAvailable !== true) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "Sandbox execution is not available for this agent on that Worker.",
          });
        }
      } else if (!report || (report.status !== "ready" && report.status !== "needs_auth")) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "This agent is not available on that Worker.",
        });
      }
      if (input.profile === "gateway") {
        await requireGatewayProfile(ctx.db, {
          workspaceId: ctx.workspace.id,
          workerId: worker.id,
          agentId: input.agentId,
        });
      }
      const cwd = await deriveChatWorkerDirectory(ctx.db, worker, input.project ?? null);
      if (!cwd) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "The Worker has no working directory for this Project.",
        });
      }

      const chat = await ctx.db.transaction(async (tx) => {
        const created = await insertChat(
          tx,
          { ...input, files: [], worker: undefined },
          ctx.workspace,
          ctx.identity.id,
        );
        await tx.insert(acpSessions).values({
          chatId: created.id,
          workspaceId: ctx.workspace.id,
          workerId: worker.id,
          agentId: input.agentId,
          profile: input.profile,
          backend: input.backend,
          agentVersion: report.version,
          cwd,
          status: "idle",
        });
        return created;
      });
      await announceChatChange(ctx.kv, await chatAudience(ctx.db, chat, ctx.workspace), {
        id: chat.id,
        workspaceId: chat.workspaceId,
      });
      return { chatId: chat.id };
    }),

  /**
   * The creator signs the chat's binding (`acpBindingStatement`): right after creation, and with
   * every audience change (`chats.setScope` takes the next one). A session id bound without a
   * Worker proof (an opened index entry) needs the workspace owner's `importProof` too.
   */
  publishBinding: acpChatProcedure
    .input(
      z.object({
        binding: acpSignedBindingInputSchema,
        importProof: acpImportProofInputSchema.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { chat, session } = ctx;
      if (chat.userId !== ctx.identity.id) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Only the Session's creator can sign it.",
        });
      }
      const binding = await verifyNextBinding(ctx.db, {
        session,
        chat,
        scope: chat.scope,
        members: await bindingAudience(ctx.db, chat),
        binding: input.binding,
      });
      let proof = {};
      if (session.sessionId && session.sessionProofKind === null) {
        if (!input.importProof) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "The workspace owner must authorize this agent session.",
          });
        }
        await verifyImportProof(ctx.db, {
          session,
          ownerId: ctx.workspace.ownerId,
          proof: input.importProof,
        });
        proof = {
          sessionProofKind: "import" as const,
          sessionProofSignerKeyId: input.importProof.signerKeyId,
          sessionProofSignature: toBuffer(input.importProof.signature),
        };
      }
      // Compare-and-set on the version the binding was built on.
      const updated = await ctx.db
        .update(acpSessions)
        .set({ ...binding, ...proof, updatedAt: new Date() })
        .where(
          and(
            eq(acpSessions.chatId, chat.id),
            sql`${acpSessions.bindingVersion} is not distinct from ${session.bindingVersion}`,
          ),
        )
        .returning({ chatId: acpSessions.chatId });
      if (updated.length === 0) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "The Session binding changed meanwhile.",
        });
      }
      await Promise.all([
        notifyWorkers(ctx.kv, [session.workerId], "acp-warm"),
        announceAcpChange(ctx.db, ctx.kv, chat, ctx.workspace),
      ]);
    }),

  /**
   * Session metadata (never conversation content): status, usage, the published audience and the
   * agent's advertised identity. Before the agent session exists, `defaults` are the agent's last
   * advertised config and commands on that Worker.
   */
  session: acpChatProcedure.output(sessionOutput).query(async ({ ctx }) => {
    const { session } = ctx;
    const [report, [worker]] = await Promise.all([
      findWorkerAgent(ctx.db, session.workerId, session.agentId),
      ctx.db
        .select({ gatewayAccess: workers.gatewayAccess })
        .from(workers)
        .where(eq(workers.id, session.workerId)),
    ]);
    const binding = storedBinding(session);
    return {
      chatId: session.chatId,
      workspace: session.workspaceId,
      workerId: session.workerId,
      agentId: session.agentId,
      profile: session.profile,
      backend: session.backend,
      agentVersion: session.agentVersion,
      cwd: session.cwd,
      sessionId: session.sessionId,
      status: session.status,
      epoch: session.epoch,
      stopReason: session.stopReason,
      sealedError:
        session.sealedError && session.sealedErrorEpoch !== null
          ? { epoch: session.sealedErrorEpoch, box: toBase64Url(session.sealedError) }
          : null,
      usage: session.usage,
      turnUsage: session.turnUsage,
      history: session.history,
      binding: binding
        ? { version: binding.version, scope: binding.scope, members: binding.members }
        : null,
      needsImportProof: session.sessionId !== null && session.sessionProofKind === null,
      agentName: report?.name ?? null,
      agentIcon: report?.icon ?? null,
      capabilities: report?.capabilities ?? null,
      gateway: session.profile === "gateway" ? { access: worker?.gatewayAccess ?? "off" } : null,
      // Native process defaults cannot describe the Gateway process's model choices.
      defaults:
        session.sessionId === null && session.profile === "native"
          ? (report?.defaults ?? null)
          : null,
    };
  }),

  /** The Session's Worker name and last heartbeat, for its offline state. */
  workerStatus: acpChatProcedure
    .output(z.object({ name: z.string().nullable(), lastSeenAt: z.number().nullable() }))
    .query(async ({ ctx }) => {
      const [worker] = await ctx.db
        .select({ name: workers.name, status: workers.status })
        .from(workers)
        .where(eq(workers.id, ctx.session.workerId));
      const seen = await lastSeen(ctx.kv, [ctx.session.workerId]);
      return {
        name: worker?.status === "active" ? worker.name : null,
        lastSeenAt: seen.get(ctx.session.workerId) ?? null,
      };
    }),

  /** The Worker-signed capsule frames of `epoch` are sealed under, while it is current. */
  streamCapsule: acpChatProcedure
    .input(z.object({ epoch: z.number().int().positive() }))
    .output(acpStreamCapsuleSchema.nullable())
    .query(({ ctx, input }) => {
      const { session } = ctx;
      if (
        session.epoch !== input.epoch ||
        !session.streamCapsule ||
        !session.streamSignature ||
        session.streamCapsuleChatEpoch === null
      ) {
        return null;
      }
      return {
        chatEpoch: session.streamCapsuleChatEpoch,
        capsule: toBase64Url(session.streamCapsule),
        signature: toBase64Url(session.streamSignature),
      };
    }),

  /**
   * The Session's frames: keeps the chat warm while subscribed, replays the current epoch from
   * its start (or after `lastEventId`), then follows it and every later epoch.
   */
  stream: acpChatProcedure.input(acpStreamInput).subscription(({ ctx, input, signal }) =>
    acpStream(ctx, {
      session: ctx.session,
      lastEventId: input.lastEventId,
      signal,
      // `ctx.session` here is the ACP row; the authorizing Better Auth session is re-read from
      // the credentials so the stream ends with it on transports without socket lifecycle.
      currentSessionId: async () => (await readSession(ctx.auth, ctx.headers))?.session.id ?? null,
    }),
  ),

  /**
   * The title a client sealed from the first prompt, for agents that send none. Ignored once the
   * chat has a title or a user renamed it.
   */
  setFallbackTitle: acpChatProcedure
    .input(z.object({ sealedTitle: sealedBoxSchema(MAX_SEALED_TITLE_BYTES) }))
    .mutation(async ({ ctx, input }) => {
      const { chat, session } = ctx;
      validateChatBox(input.sealedTitle, chat.keyEpoch);
      if (session.userTitled || chat.sealedTitle) return;
      const updated = await ctx.db
        .update(chats)
        .set({
          sealedTitle: toBuffer(input.sealedTitle.box),
          sealedTitleEpoch: input.sealedTitle.epoch,
        })
        .where(
          and(
            eq(chats.id, chat.id),
            isNull(chats.sealedTitle),
            eq(chats.keyEpoch, input.sealedTitle.epoch),
            eq(chats.rekey, false),
          ),
        )
        .returning({ id: chats.id });
      if (updated.length > 0) {
        await announceAcpChange(ctx.db, ctx.kv, chat, ctx.workspace, { lists: true });
      }
    }),

  /**
   * First step of a fork at the latest turn: creates the target chat (the caller is its creator,
   * scope and Project follow the source) bound to the same Worker, agent and directory. The caller
   * then signs its binding and the fork command (`startFork`).
   */
  fork: acpChatProcedure
    .input(
      z.object({
        keys: chatKeysSetupSchema,
        members: z.array(userIdSchema).max(MAX_CHAT_MEMBERS).optional(),
      }),
    )
    .output(z.object({ chatId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const { session, chat } = ctx;
      const report = await findWorkerAgent(ctx.db, session.workerId, session.agentId);
      if (!report?.capabilities.fork || !session.sessionId) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "This agent cannot fork." });
      }
      if (ACP_BUSY_STATUSES.includes(session.status)) {
        throw new TRPCError({ code: "CONFLICT", message: "Stop the agent before forking." });
      }
      await requireCertifiedWorker(ctx.db, ctx.workspace, session.workerId);
      const target = await ctx.db.transaction(async (tx) => {
        const created = await insertChat(
          tx,
          {
            scope: chat.scope,
            members: chat.scope === "shared" ? (input.members ?? []) : undefined,
            keys: input.keys,
            project: chat.projectId ?? undefined,
            files: [],
            worker: undefined,
          },
          ctx.workspace,
          ctx.identity.id,
        );
        await tx.insert(acpSessions).values({
          chatId: created.id,
          workspaceId: session.workspaceId,
          workerId: session.workerId,
          agentId: session.agentId,
          profile: session.profile,
          backend: session.backend,
          agentVersion: session.agentVersion,
          cwd: session.cwd,
          status: "starting",
        });
        return created;
      });
      await announceAcpChange(ctx.db, ctx.kv, target, ctx.workspace, { lists: true });
      return { chatId: target.id };
    }),

  /**
   * Second step of a fork: the target's creator publishes its binding (version 1) and queues the
   * signed `fork` command, whose statement names the source chat. Retrying with the same command
   * is a no-op.
   */
  startFork: acpChatProcedure
    .input(
      z.object({
        target: z.string().min(1).max(64),
        binding: acpSignedBindingInputSchema,
        signed: acpSignedCommandInputSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { session } = ctx;
      const access = await authorizeChat(ctx.db, input.target, ctx.identity.id);
      const target = access ? await findAcpSession(ctx.db, input.target) : null;
      if (!access || !target)
        throw new TRPCError({ code: "NOT_FOUND", message: "Chat not found." });
      if (
        access.chat.userId !== ctx.identity.id ||
        target.workerId !== session.workerId ||
        !session.sessionId ||
        !session.bindingVersion
      ) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid fork." });
      }
      await verifySignedCommand(ctx.db, {
        workspaceId: session.workspaceId,
        workerId: session.workerId,
        chatId: session.chatId,
        kind: "fork",
        userId: ctx.identity.id,
        signed: input.signed,
      });
      const bindingColumns =
        target.bindingVersion === null
          ? await verifyNextBinding(ctx.db, {
              session: target,
              chat: access.chat,
              scope: access.chat.scope,
              members: await bindingAudience(ctx.db, access.chat),
              binding: input.binding,
            })
          : null;
      const command = await ctx.db.transaction(async (tx) => {
        if (bindingColumns) {
          await tx
            .update(acpSessions)
            .set({ ...bindingColumns, updatedAt: new Date() })
            .where(and(eq(acpSessions.chatId, target.chatId), isNull(acpSessions.bindingVersion)));
        }
        return insertCommand(tx, {
          workspaceId: session.workspaceId,
          workerId: session.workerId,
          chatId: session.chatId,
          kind: "fork",
          signed: input.signed,
          byUserId: ctx.identity.id,
          forkTargetChatId: target.chatId,
        });
      });
      if (command.created) await notifyWorkers(ctx.kv, [session.workerId], "acp-commands");
      await announceAcpChange(ctx.db, ctx.kv, access.chat, access.workspace);
    }),
};

/** Machine procedures of the `worker.acp` router for warm Sessions and frames. */
export const acpStreamMachineProcedures = {
  /**
   * The Worker's warm Sessions (someone watches them): it streams frames for these only, each
   * with the E2EE facts it verifies first. At most `ACP_WARM_SESSIONS_MAX`.
   */
  warmSessions: workerProcedure
    .output(
      z.array(
        z.object({
          chatId: z.string(),
          epoch: z.number(),
          agentId: z.string(),
          profile: acpProfileSchema,
          backend: acpBackendSchema,
          cwd: z.string(),
          sessionId: z.string().nullable(),
          status: acpSessionStatusSchema,
          e2ee: acpChatE2eeSchema,
        }),
      ),
    )
    .query(async ({ ctx }) => {
      const chatIds = await warmChats(ctx.kv, ctx.worker.id);
      if (chatIds.length === 0) return [];
      const rows = await ctx.db
        .select({
          session: acpSessions,
          chat: chats,
          workspace: {
            id: workspaces.id,
            ownerId: workspaces.ownerId,
            keyEpoch: workspaces.keyEpoch,
          },
        })
        .from(acpSessions)
        .innerJoin(chats, eq(chats.id, acpSessions.chatId))
        .innerJoin(workspaces, eq(workspaces.id, chats.workspaceId))
        .where(and(eq(acpSessions.workerId, ctx.worker.id), inArray(acpSessions.chatId, chatIds)));
      return Promise.all(
        rows.map(async ({ session, chat, workspace }) => ({
          chatId: session.chatId,
          epoch: session.epoch,
          agentId: session.agentId,
          profile: session.profile,
          backend: session.backend,
          cwd: session.cwd,
          sessionId: session.sessionId,
          status: session.status,
          e2ee: await chatE2ee(ctx.db, session, chat, workspace),
        })),
      );
    }),

  /**
   * The chat's current public key epoch for sealing frames, requests, titles and errors. Only a
   * locator: the Worker verifies the signatures and binding before sealing to it. `rekey`: the
   * key must be replaced first.
   */
  chatKey: workerProcedure
    .input(z.object({ chatId: z.string().min(1).max(64) }))
    .query(async ({ ctx, input }) => {
      const { chat, workspace } = await machineChat(ctx.db, ctx.worker.id, input.chatId);
      const [key] = await ctx.db
        .select()
        .from(e2eeChatKeys)
        .where(and(eq(e2eeChatKeys.chatId, chat.id), eq(e2eeChatKeys.epoch, chat.keyEpoch)));
      if (!key) return null;
      return {
        e2eeId: chat.e2eeId,
        epoch: key.epoch,
        keyId: key.keyId,
        suite: key.suite,
        publicKey: toBase64Url(key.publicKey),
        signerKeyId: key.signerKeyId,
        signature: key.signature ? toBase64Url(key.signature) : null,
        bindingSignature: key.bindingSignature ? toBase64Url(key.bindingSignature) : null,
        bindingMembers: key.bindingMembers,
        rekey: await chatKeyIsStale(ctx.db, chat, workspace),
      };
    }),

  /**
   * Opens a new frame epoch with the Worker-signed capsule its frames are sealed under, sealed to
   * the chat's current (not stale) key. Retrying the current epoch with the same capsule is
   * accepted; other bytes, or an epoch not above the current one, are refused (`CONFLICT`: open a
   * higher one). `accepted: false` while nobody watches.
   */
  startEpoch: workerProcedure
    .input(
      z.object({
        chatId: z.string().min(1).max(64),
        epoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        capsule: acpStreamCapsuleInputSchema,
      }),
    )
    .output(z.object({ accepted: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const { session, chat, workspace } = await machineChat(ctx.db, ctx.worker.id, input.chatId);
      if (
        input.capsule.chatEpoch !== chat.keyEpoch ||
        (await chatKeyIsStale(ctx.db, chat, workspace))
      ) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid encrypted content." });
      }
      if (input.epoch === session.epoch && session.streamCapsule && session.streamSignature) {
        const same =
          Buffer.compare(session.streamCapsule, toBuffer(input.capsule.capsule)) === 0 &&
          Buffer.compare(session.streamSignature, toBuffer(input.capsule.signature)) === 0;
        if (!same) throw new TRPCError({ code: "CONFLICT", message: "Epoch already opened." });
        return { accepted: true };
      }
      if (!(await isWarm(ctx.kv, ctx.worker.id, chat.id))) return { accepted: false };
      if (input.epoch <= session.epoch) {
        throw new TRPCError({ code: "CONFLICT", message: "Stale epoch." });
      }
      const updated = await ctx.db
        .update(acpSessions)
        .set({
          epoch: input.epoch,
          streamCapsule: toBuffer(input.capsule.capsule),
          streamCapsuleChatEpoch: input.capsule.chatEpoch,
          streamSignature: toBuffer(input.capsule.signature),
        })
        .where(and(eq(acpSessions.chatId, chat.id), eq(acpSessions.epoch, session.epoch)))
        .returning({ chatId: acpSessions.chatId });
      if (updated.length === 0) throw new TRPCError({ code: "CONFLICT", message: "Stale epoch." });
      await supersedeEpoch(ctx, chat.id, session.epoch);
      return { accepted: true };
    }),

  /**
   * Appends sealed frames to the current epoch in sequence order (exact retries are skipped).
   * `cold`: stop relaying; `restart`: open a new epoch with a snapshot. No Postgres write.
   */
  appendFrames: workerProcedure
    .input(
      z.object({
        chatId: z.string().min(1).max(64),
        epoch: z.number().int().positive(),
        frames: z.array(acpFrameInputSchema).min(1).max(ACP_FRAMES_PER_APPEND),
      }),
    )
    .output(z.object({ status: z.enum(["ok", "cold", "restart"]) }))
    .mutation(async ({ ctx, input }) => ({
      status: await appendFrames(ctx, ctx.worker.id, input),
    })),
};
