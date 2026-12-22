import { TRPCError } from "@trpc/server";
import {
  acpBackendSchema,
  acpProfileSchema,
  acpSignedBindingInputSchema,
} from "contracts/acp/contract";
import { chatInterruptionSchema, chatScopeSchema, MAX_CHAT_MEMBERS } from "contracts/chatroom/chat";
import { responseFormatSchema } from "contracts/chatroom/response-format";
import { keyIdSchema } from "contracts/e2ee/account";
import {
  chatCapsuleSchema,
  chatKeyInputSchema,
  chatKeysSetupSchema,
  chatWrapRowSchema,
  MAX_CHAT_WRAPS,
  MAX_MESSAGE_ENVELOPE_BYTES,
  MAX_SEALED_QUEUE_BYTES,
  MAX_SEALED_TITLE_BYTES,
  sealedBoxSchema,
  wrapInputSchema,
} from "contracts/e2ee/chat-keys";
import { boxField, userIdSchema } from "contracts/e2ee/keys";
import { MAX_CHAT_FILES } from "contracts/files";
import {
  chatWorkerGrantSchema,
  chatWorkerSelectionInputSchema,
  chatWorkerSelectionSchema,
  workerIdSchema,
} from "contracts/worker/chat-tools";
import { and, asc, desc, eq, isNotNull, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import { toBase64Url } from "radium-crypto";
import { z } from "zod";

import { toBuffer } from "platform/db/bytes";
import { newId } from "platform/db/id";
import {
  chatMessages,
  type ChatRow,
  chats,
  e2eeCapsules,
  e2eeChatKeyWraps,
  type E2eeChatKeyWrapRow,
} from "platform/db/schema/chats";
import { projects } from "platform/db/schema/projects";
import { e2eeLegacyCustody } from "platform/db/schema/e2ee";
import { activeIdentity, lockWorkspace } from "platform/e2ee/policy";
import { linkChatFiles } from "../files/chat-files";
import { enqueue, wakeJobRunners } from "platform/jobs/enqueue";
import type { Database } from "platform/ports/types";
import { router } from "platform/trpc/init";
import type { AcpChatPort, AcpSessionInfo, WorkerSelectionPort } from "platform/trpc/context";
import { workspaceProcedure } from "platform/workspaces/procedures";
import {
  canManageChat,
  chatActorProcedure,
  chatMemberIds,
  chatProcedure,
  type ChatWorkspace,
  managedChatProcedure,
  setChatMembers,
  visibleIn,
} from "./access";
import { announceChatChange, chatAudience } from "./audience";
import {
  acpDeletionInput,
  CHAT_DELETED_JOB,
  TELEMETRY_GC_JOB,
  type AcpDeletionInput,
  type ChatDeletedPayload,
} from "./deletion";
import { generationProcedures } from "./generation-procedures";
import { changeChatScope, insertChatKeysSetup, lockChat, wrapOutput } from "./keys";
import {
  invalidSealedContent,
  validateChatBox,
  validateChatCapsule,
  validateMessageEnvelope,
} from "./sealing";

/** Messages a fork may seed. */
const MAX_FORK_MESSAGES = 5_000;
/** Home rows per page. */
const MAX_PAGE = 100;
/** Pinned chats read per Home view. */
const MAX_PINNED = 100;

const projectIdSchema = z.string().min(1).max(64);

const sealedBoxOutput = z.object({ epoch: z.number(), box: z.string() });

function boxOutput(box: Buffer | null, epoch: number | null) {
  return box && epoch !== null ? { epoch, box: toBase64Url(box) } : null;
}

/** A Project of the same workspace, or `NOT_FOUND`. Filing never changes visibility. */
async function requireWorkspaceProject(db: Database, workspaceId: string, projectId: string) {
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.workspaceId, workspaceId)));
  if (!project) throw new TRPCError({ code: "NOT_FOUND", message: "Project not found." });
}

export const createInput = z.object({
  scope: chatScopeSchema,
  /** Picked members of a `shared` chat; only allowed for that scope. */
  members: z.array(userIdSchema).max(MAX_CHAT_MEMBERS).optional(),
  keys: chatKeysSetupSchema,
  project: projectIdSchema.optional(),
  /** Pending uploads (or files of chats the caller reads) to attach; see `linkChatFiles`. */
  files: z.array(z.string().min(1).max(64)).max(MAX_CHAT_FILES).default([]),
  /** The draft's Worker selection; workspace owner only (`workers/selection.ts`). */
  worker: chatWorkerSelectionInputSchema.optional(),
  /** The draft's reply format; omitted follows the workspace default. */
  responseFormat: responseFormatSchema.optional(),
});

/** No Worker selection; the fallback for embedders that wire no selection port (drafts pick none). */
const noWorkerSelection = {
  workerId: null,
  workerDirectory: null,
  workerTools: null,
  workerExecutionTarget: null,
  workerGrant: null,
} satisfies WorkerSelectionPort["none"];

/** The host-wired Worker-selection policy, or an internal error when the host wired none. */
function requireWorkerSelection(port: WorkerSelectionPort | null): WorkerSelectionPort {
  if (!port) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Worker selection is not wired.",
    });
  }
  return port;
}

/**
 * Inserts a new chat with its first key epoch and members in the caller's transaction; validation
 * of keys and members rolls the insert back. ACP session creation (the host's acp domain) creates
 * its chats through it as well, always without a Worker selection; the browser `create`/`fork`
 * procedures pass the context's selection port for drafts that pick a Worker.
 */
export async function insertChat(
  tx: Database,
  input: z.output<typeof createInput> & {
    sealedQueue?: { epoch: number; box: Uint8Array };
  },
  workspace: ChatWorkspace,
  userId: string,
  workerSelection?: WorkerSelectionPort | null,
): Promise<ChatRow> {
  const members = input.members ?? [];
  if (input.scope !== "shared" && input.members !== undefined) invalidSealedContent();
  if (input.sealedQueue) validateChatBox(input.sealedQueue, 1);
  if (input.project) await requireWorkspaceProject(tx, workspace.id, input.project);
  const selection = workerSelection ?? null;
  const worker = input.worker
    ? await requireWorkerSelection(selection).resolve(tx, {
        requested: input.worker,
        userId,
        workspace,
        projectId: input.project ?? null,
        current: selection?.none ?? noWorkerSelection,
      })
    : (selection?.none ?? noWorkerSelection);

  const [chat] = await tx
    .insert(chats)
    .values({
      id: newId(),
      workspaceId: workspace.id,
      userId,
      scope: input.scope,
      projectId: input.project ?? null,
      e2eeId: input.keys.e2eeId,
      keyEpoch: 1,
      sealedQueue: input.sealedQueue ? toBuffer(input.sealedQueue.box) : null,
      sealedQueueEpoch: input.sealedQueue?.epoch ?? null,
      ...worker,
      responseFormat: input.responseFormat ?? null,
    })
    .returning();
  if (!chat) throw new Error("Chat insert returned nothing");
  await setChatMembers(tx, chat, workspace, members);
  await insertChatKeysSetup(tx, { chat, workspace, members, keys: input.keys });
  await linkChatFiles(tx, {
    chatId: chat.id,
    workspaceId: workspace.id,
    userId,
    fileIds: input.files,
  });
  return chat;
}

function projectFilter(project: string | null | undefined): SQL | undefined {
  if (project === undefined) return undefined;
  return project === null ? isNull(chats.projectId) : eq(chats.projectId, project);
}

const chatRowSchema = z.object({
  id: z.string(),
  scope: chatScopeSchema,
  e2eeId: z.string(),
  sealedTitle: sealedBoxOutput.nullable(),
  /** The one wrap opening the title's epoch for the caller, when they have one. */
  wrap: chatWrapRowSchema.nullable(),
  pinnedAt: z.number().nullable(),
  lastInteractionAt: z.number(),
  activeStream: z.boolean(),
  canManage: z.boolean(),
  project: z.string().nullable(),
  /** The ACP agent running the chat (name from the workspace definition), `null` for Radium's. */
  agent: z.object({ agentId: z.string(), name: z.string(), workerId: z.string() }).nullable(),
});

/**
 * ACP bindings of `chatIds` with the agent's configured name (the agent id once its definition is
 * gone) and whether a turn is in flight, through the host-wired AcpChatPort. Without a port no
 * chat is an ACP chat.
 */
async function acpRows(db: Database, chatIds: string[], acpChat: AcpChatPort | null) {
  if (!acpChat || chatIds.length === 0)
    return new Map<string, { agentId: string; name: string; workerId: string; busy: boolean }>();
  const rows = await acpChat.sessionsForChats(db, chatIds);
  return new Map(rows.map((row) => [row.chatId, row]));
}

/**
 * Home rows with the single wrap each needs to open its title: the caller's identity wrap of the
 * title's epoch, else (workspace chats) the newest workspace wrap of it. One extra statement.
 */
async function chatRows(
  db: Database,
  workspace: ChatWorkspace,
  userId: string,
  rows: ChatRow[],
  acpChat: AcpChatPort | null,
): Promise<z.infer<typeof chatRowSchema>[]> {
  const identity = rows.length > 0 ? await activeIdentity(db, userId) : undefined;
  const titleEpoch = (chat: ChatRow) => chat.sealedTitleEpoch ?? chat.keyEpoch;
  const wraps =
    rows.length === 0
      ? []
      : await db
          .select()
          .from(e2eeChatKeyWraps)
          .where(
            and(
              or(
                ...rows.map((chat) =>
                  and(
                    eq(e2eeChatKeyWraps.chatId, chat.id),
                    eq(e2eeChatKeyWraps.chatEpoch, titleEpoch(chat)),
                  ),
                ),
              ),
              or(
                eq(e2eeChatKeyWraps.recipient, "workspace"),
                and(
                  eq(e2eeChatKeyWraps.userId, userId),
                  eq(e2eeChatKeyWraps.recipientKeyId, identity?.keyId ?? ""),
                ),
              ),
            ),
          );
  const byChat = new Map<string, E2eeChatKeyWrapRow>();
  for (const wrap of wraps) {
    const current = byChat.get(wrap.chatId);
    const better =
      !current ||
      (wrap.recipient === "identity" && current.recipient !== "identity") ||
      (wrap.recipient === current.recipient &&
        (wrap.workspaceEpoch ?? 0) > (current.workspaceEpoch ?? 0));
    if (better) byChat.set(wrap.chatId, wrap);
  }
  const agents = await acpRows(
    db,
    rows.map((chat) => chat.id),
    acpChat,
  );
  return rows.map((chat) => {
    const wrap = byChat.get(chat.id);
    const usable = wrap && (wrap.recipient === "identity" || chat.scope === "workspace");
    const agent = agents.get(chat.id);
    return {
      id: chat.id,
      scope: chat.scope,
      e2eeId: chat.e2eeId,
      sealedTitle: boxOutput(chat.sealedTitle, chat.sealedTitleEpoch),
      wrap: usable ? wrapOutput(wrap) : null,
      pinnedAt: chat.pinnedAt?.getTime() ?? null,
      lastInteractionAt: chat.lastInteractionAt.getTime(),
      activeStream: chat.activeStreamId !== null || !!agent?.busy,
      // Everyone who sees an ACP chat may rename, pin and delete it.
      canManage: canManageChat(chat, workspace, userId) || !!agent,
      project: chat.projectId,
      agent: agent ? { agentId: agent.agentId, name: agent.name, workerId: agent.workerId } : null,
    };
  });
}

/**
 * The `chat.deleted` payload for one deletion: the chat and session snapshots the handler needs
 * after the rows cascade away, with signed bytes as base64url (job payloads are JSON). The
 * binding/proof nulling matches what the inline queue checked before extraction: no complete
 * binding or proof, nothing is queued for the Worker.
 */
function chatDeletedPayload(
  chat: ChatDeletedPayload["chat"],
  session: AcpSessionInfo,
  byUserId: string,
  request: AcpDeletionInput,
): ChatDeletedPayload {
  let sessionProof: ChatDeletedPayload["session"]["sessionProof"] = null;
  if (session.sessionProofKind === "worker" && session.sessionProofSignature !== null) {
    sessionProof = { kind: "worker", signature: toBase64Url(session.sessionProofSignature) };
  } else if (session.sessionProofKind === "import" && session.sessionProofSignature !== null) {
    sessionProof = {
      kind: "import",
      signerKeyId: session.sessionProofSignerKeyId ?? "",
      signature: toBase64Url(session.sessionProofSignature),
    };
  }
  return {
    workspaceId: session.workspaceId,
    chat,
    byUserId,
    request: {
      deleteInAgent: request.deleteInAgent,
      signed: {
        clientId: request.signed.clientId,
        payload: toBase64Url(request.signed.payload),
        signature: toBase64Url(request.signed.signature),
        signerKeyId: request.signed.signerKeyId,
      },
    },
    session: {
      workspaceId: session.workspaceId,
      workerId: session.workerId,
      agentId: session.agentId,
      profile: session.profile,
      ...(session.backend === "sandbox" ? { backend: session.backend } : {}),
      cwd: session.cwd,
      sessionId: session.sessionId,
      binding:
        session.bindingVersion === null ||
        session.bindingScope === null ||
        session.bindingSignature === null ||
        session.bindingSignerKeyId === null
          ? null
          : {
              version: session.bindingVersion,
              scope: session.bindingScope,
              members: session.bindingMembers ?? [],
              signerKeyId: session.bindingSignerKeyId,
              signature: toBase64Url(session.bindingSignature),
            },
      sessionProof,
    },
  };
}

const cursorSchema = z.object({ at: z.number(), id: z.string().max(64) });

export const chatsRouter = router({
  /**
   * Creates a chat with its keys and the sealed first prompt, which the first turn consumes.
   * `workspace` chats need workspace keys (their wraps go to the workspace member key); other
   * scopes need the creator's identity (and each picked member's) to be wrapped to.
   */
  create: workspaceProcedure
    .input(createInput.extend({ sealedQueue: sealedBoxSchema(MAX_SEALED_QUEUE_BYTES) }))
    .output(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const chat = await ctx.db.transaction(async (tx) =>
        insertChat(tx, input, ctx.workspace, ctx.identity.id, ctx.workerSelection),
      );
      await announceChatChange(ctx.kv, await chatAudience(ctx.db, chat, ctx.workspace), {
        id: chat.id,
        workspaceId: chat.workspaceId,
      });
      return { id: chat.id };
    }),

  /**
   * Creates a chat seeded with an existing history, re-sealed by the client to the new chat's key
   * (capsules of epoch 1 and one envelope per message), optionally with a queued prompt.
   */
  fork: workspaceProcedure
    .input(
      createInput.extend({
        capsules: z.array(chatCapsuleSchema).max(MAX_FORK_MESSAGES),
        messages: z
          .array(
            z.object({
              messageId: z.string().min(1).max(128),
              capsuleId: keyIdSchema,
              envelope: boxField(MAX_MESSAGE_ENVELOPE_BYTES),
            }),
          )
          .max(MAX_FORK_MESSAGES),
        sealedQueue: sealedBoxSchema(MAX_SEALED_QUEUE_BYTES).optional(),
      }),
    )
    .output(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const capsuleIds = new Set<string>();
      for (const capsule of input.capsules) {
        validateChatCapsule(capsule);
        if (capsule.chatEpoch !== 1 || capsuleIds.has(capsule.capsuleId)) invalidSealedContent();
        capsuleIds.add(capsule.capsuleId);
      }
      const messageIds = new Set<string>();
      for (const message of input.messages) {
        if (messageIds.has(message.messageId) || !capsuleIds.has(message.capsuleId)) {
          invalidSealedContent();
        }
        validateMessageEnvelope(message.envelope, message.capsuleId);
        messageIds.add(message.messageId);
      }

      const chat = await ctx.db.transaction(async (tx) => {
        const created = await insertChat(
          tx,
          input,
          ctx.workspace,
          ctx.identity.id,
          ctx.workerSelection,
        );
        if (input.capsules.length > 0) {
          await tx.insert(e2eeCapsules).values(
            input.capsules.map((capsule) => ({
              id: newId(),
              chatId: created.id,
              capsuleId: capsule.capsuleId,
              chatEpoch: capsule.chatEpoch,
              capsule: toBuffer(capsule.capsule),
            })),
          );
        }
        if (input.messages.length > 0) {
          await tx.insert(chatMessages).values(
            input.messages.map((message, position) => ({
              id: newId(),
              chatId: created.id,
              position,
              messageId: message.messageId,
              revision: 1,
              capsuleId: message.capsuleId,
              envelope: toBuffer(message.envelope),
            })),
          );
        }
        return created;
      });
      await announceChatChange(ctx.kv, await chatAudience(ctx.db, chat, ctx.workspace), {
        id: chat.id,
        workspaceId: chat.workspaceId,
      });
      return { id: chat.id };
    }),

  /** Chat metadata for an open Session, without history (that is `messages`). */
  get: chatProcedure
    .output(
      z.object({
        id: z.string(),
        workspace: z.string(),
        scope: chatScopeSchema,
        creatorId: z.string(),
        canManage: z.boolean(),
        canManageScope: z.boolean(),
        e2eeId: z.string(),
        keyEpoch: z.number(),
        rekey: z.boolean(),
        sealedTitle: sealedBoxOutput.nullable(),
        sealedQueue: sealedBoxOutput.nullable(),
        activeStream: z.boolean(),
        interruption: chatInterruptionSchema.nullable(),
        project: z.string().nullable(),
        /** The owner-set Worker selection, `null` when none. */
        worker: chatWorkerSelectionSchema.nullable(),
        /** The chat's own reply format; `null` follows the workspace default. */
        responseFormat: responseFormatSchema.nullable(),
        /**
         * The ACP agent session the chat is bound to (`acp.session` has its state), `null` for
         * Radium's built-in agent.
         */
        agent: z
          .object({
            workerId: z.string(),
            agentId: z.string(),
            profile: acpProfileSchema,
            backend: acpBackendSchema,
            agentVersion: z.string(),
            cwd: z.string(),
            sessionId: z.string().nullable(),
          })
          .nullable(),
      }),
    )
    .query(async ({ ctx }) => {
      const { chat, workspace } = ctx;
      const acpSession = ctx.acpChat ? await ctx.acpChat.sessionForChat(ctx.db, chat.id) : null;
      return {
        id: chat.id,
        workspace: workspace.id,
        scope: chat.scope,
        creatorId: chat.userId,
        canManage: canManageChat(chat, workspace, ctx.identity.id) || acpSession !== null,
        canManageScope: chat.userId === ctx.identity.id,
        e2eeId: chat.e2eeId,
        keyEpoch: chat.keyEpoch,
        rekey: chat.rekey,
        sealedTitle: boxOutput(chat.sealedTitle, chat.sealedTitleEpoch),
        sealedQueue: boxOutput(chat.sealedQueue, chat.sealedQueueEpoch),
        activeStream: chat.activeStreamId !== null || acpSession?.busy === true,
        interruption: chat.interruption,
        project: chat.projectId,
        worker: ctx.workerSelection?.selectionOf(chat) ?? null,
        responseFormat: chat.responseFormat,
        agent: acpSession
          ? {
              workerId: acpSession.workerId,
              agentId: acpSession.agentId,
              profile: acpSession.profile,
              backend: acpSession.backend,
              agentVersion: acpSession.agentVersion,
              cwd: acpSession.cwd,
              sessionId: acpSession.sessionId,
            }
          : null,
      };
    }),

  /**
   * The full sealed history of an open Session with the capsules it needs, and whether a
   * generation was running when it was read.
   */
  messages: chatProcedure
    .output(
      z.object({
        entries: z.array(
          z.object({
            position: z.number(),
            messageId: z.string(),
            revision: z.number(),
            capsuleId: z.string(),
            envelope: z.string(),
          }),
        ),
        capsules: z.array(
          z.object({ capsuleId: z.string(), chatEpoch: z.number(), capsule: z.string() }),
        ),
        activeStream: z.boolean(),
      }),
    )
    .query(async ({ ctx }) => {
      const [entries, capsules] = await Promise.all([
        ctx.db
          .select()
          .from(chatMessages)
          .where(eq(chatMessages.chatId, ctx.chat.id))
          .orderBy(asc(chatMessages.position)),
        ctx.db.select().from(e2eeCapsules).where(eq(e2eeCapsules.chatId, ctx.chat.id)),
      ]);
      return {
        entries: entries.map((row) => ({
          position: row.position,
          messageId: row.messageId,
          revision: row.revision,
          capsuleId: row.capsuleId,
          envelope: toBase64Url(row.envelope),
        })),
        capsules: capsules.map((row) => ({
          capsuleId: row.capsuleId,
          chatEpoch: row.chatEpoch,
          capsule: toBase64Url(row.capsule),
        })),
        activeStream: ctx.chat.activeStreamId !== null,
      };
    }),

  /**
   * Sealed legacy sidecars of this chat that only a client key can open (kind != custody:
   * custody converts server-side, see chats/custody.ts). Boxes are ciphertext; the client
   * opens them with the chat seed and converts via `convertLegacyMessages` + `rename`.
   */
  legacyCustody: chatProcedure
    .output(
      z.array(
        z.object({
          id: z.string(),
          tableName: z.string(),
          recordId: z.string(),
          kind: z.string(),
          keyId: z.string(),
          epoch: z.number(),
          box: z.string(),
        }),
      ),
    )
    .query(async ({ ctx }) =>
      (
        await ctx.db
          .select()
          .from(e2eeLegacyCustody)
          .where(eq(e2eeLegacyCustody.chatId, ctx.chat.id))
          .orderBy(asc(e2eeLegacyCustody.createdAt))
      )
        .filter((row) => row.kind !== "custody")
        .map((row) => ({
          id: row.id,
          tableName: row.tableName,
          recordId: row.recordId,
          kind: row.kind,
          keyId: row.keyId,
          epoch: row.epoch,
          box: toBase64Url(row.box),
        })),
    ),

  /**
   * Appends client-converted legacy messages (sealed to the current epoch, one capsule) after
   * the chat's native history. Message ids already present are skipped, so a retried conversion
   * cannot duplicate. This is the write half of legacy conversion; `dropLegacyCustody` removes
   * each converted sidecar.
   */
  convertLegacyMessages: chatActorProcedure
    .input(
      z.object({
        capsule: chatCapsuleSchema,
        messages: z
          .array(
            z.object({
              messageId: z.string().min(1).max(128),
              envelope: boxField(MAX_MESSAGE_ENVELOPE_BYTES),
            }),
          )
          .max(MAX_FORK_MESSAGES),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (input.capsule.chatEpoch !== ctx.chat.keyEpoch) invalidSealedContent();
      validateChatCapsule(input.capsule);
      for (const message of input.messages) {
        validateMessageEnvelope(message.envelope, input.capsule.capsuleId);
      }
      await ctx.db.transaction(async (tx) => {
        const existing = await tx
          .select({ messageId: chatMessages.messageId, position: chatMessages.position })
          .from(chatMessages)
          .where(eq(chatMessages.chatId, ctx.chat.id));
        const known = new Set(existing.map((row) => row.messageId));
        const fresh = input.messages.filter((message) => !known.has(message.messageId));
        if (fresh.length === 0) return;
        const offset = existing.reduce((max, row) => Math.max(max, row.position + 1), 0);
        await tx.insert(e2eeCapsules).values({
          id: newId(),
          chatId: ctx.chat.id,
          capsuleId: input.capsule.capsuleId,
          chatEpoch: input.capsule.chatEpoch,
          capsule: toBuffer(input.capsule.capsule),
        });
        await tx.insert(chatMessages).values(
          fresh.map((message, index) => ({
            id: newId(),
            chatId: ctx.chat.id,
            position: offset + index,
            messageId: message.messageId,
            revision: 1,
            capsuleId: input.capsule.capsuleId,
            envelope: toBuffer(message.envelope),
          })),
        );
      });
      await announceChatChange(ctx.kv, await chatAudience(ctx.db, ctx.chat, ctx.workspace), {
        id: ctx.chat.id,
        workspaceId: ctx.workspace.id,
      });
    }),

  /** Deletes one converted legacy sidecar of this chat (client confirmed the native write). */
  dropLegacyCustody: chatActorProcedure
    .input(z.object({ sidecarId: z.string().min(1).max(64) }))
    .mutation(async ({ ctx, input }) => {
      await ctx.db
        .delete(e2eeLegacyCustody)
        .where(
          and(eq(e2eeLegacyCustody.id, input.sidecarId), eq(e2eeLegacyCustody.chatId, ctx.chat.id)),
        );
    }),

  /**
   * One page of the caller's visible, unpinned chats of a workspace, newest first, keyset on
   * `(lastInteractionAt, id)`. `project: null` lists chats without a Project. Pinned chats come
   * from `listPinned`.
   */
  list: workspaceProcedure
    .input(
      z.object({
        project: projectIdSchema.nullable().optional(),
        cursor: cursorSchema.nullable().optional(),
        limit: z.number().int().min(1).max(MAX_PAGE).default(30),
      }),
    )
    .output(z.object({ page: z.array(chatRowSchema), continueCursor: cursorSchema.nullable() }))
    .query(async ({ ctx, input }) => {
      const { cursor } = input;
      const rows = await ctx.db
        .select()
        .from(chats)
        .where(
          and(
            visibleIn(ctx.workspace.id, ctx.identity.id),
            isNull(chats.pinnedAt),
            projectFilter(input.project),
            cursor
              ? or(
                  lt(chats.lastInteractionAt, new Date(cursor.at)),
                  and(eq(chats.lastInteractionAt, new Date(cursor.at)), lt(chats.id, cursor.id)),
                )
              : undefined,
          ),
        )
        .orderBy(desc(chats.lastInteractionAt), desc(chats.id))
        .limit(input.limit + 1);
      const page = rows.slice(0, input.limit);
      const last = page.at(-1);
      return {
        page: await chatRows(ctx.db, ctx.workspace, ctx.identity.id, page, ctx.acpChat),
        continueCursor:
          rows.length > input.limit && last
            ? { at: last.lastInteractionAt.getTime(), id: last.id }
            : null,
      };
    }),

  /** Every visible pinned chat (bounded) under the same filters as `list`, newest pin first. */
  listPinned: workspaceProcedure
    .input(z.object({ project: projectIdSchema.nullable().optional() }))
    .output(z.array(chatRowSchema))
    .query(async ({ ctx, input }) => {
      const rows = await ctx.db
        .select()
        .from(chats)
        .where(
          and(
            visibleIn(ctx.workspace.id, ctx.identity.id),
            isNotNull(chats.pinnedAt),
            projectFilter(input.project),
          ),
        )
        .orderBy(desc(chats.pinnedAt), desc(chats.id))
        .limit(MAX_PINNED);
      return chatRows(ctx.db, ctx.workspace, ctx.identity.id, rows, ctx.acpChat);
    }),

  /**
   * Files a chat under a Project of its workspace, or unfiles it (`null`). Managers only. A chat
   * with a Worker gets its directory derived again for the new Project's folders.
   */
  setProject: managedChatProcedure
    .input(z.object({ project: projectIdSchema.nullable() }))
    .mutation(async ({ ctx, input }) => {
      if (input.project) await requireWorkspaceProject(ctx.db, ctx.workspace.id, input.project);
      const worker =
        input.project === ctx.chat.projectId || ctx.chat.workerId === null
          ? {}
          : await requireWorkerSelection(ctx.workerSelection).rederiveForProject(
              ctx.db,
              ctx.chat,
              input.project,
            );
      await ctx.db
        .update(chats)
        .set({ projectId: input.project, ...worker })
        .where(eq(chats.id, ctx.chat.id));
      await announceChatChange(ctx.kv, await chatAudience(ctx.db, ctx.chat, ctx.workspace), {
        id: ctx.chat.id,
        workspaceId: ctx.workspace.id,
      });
    }),

  /**
   * Sets (or clears, `null`) the chat's Worker selection. Workspace owner only, as a manager of the
   * chat. The directory is derived server-side: a changed Worker gets the chat Project's folder on
   * it, else its temp directory; toggling tools keeps the stored one.
   */
  setWorker: managedChatProcedure
    .input(z.object({ selection: chatWorkerSelectionInputSchema.nullable() }))
    .mutation(async ({ ctx, input }) => {
      const selection = requireWorkerSelection(ctx.workerSelection);
      selection.requireConfigurationAuthority(ctx.workspace, ctx.identity.id);
      // An ACP Session lives in its agent on its Worker; it cannot move.
      if (ctx.acpChat && (await ctx.acpChat.sessionForChat(ctx.db, ctx.chat.id))) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Agent Sessions keep their Worker." });
      }
      const worker = input.selection
        ? await selection.resolve(ctx.db, {
            requested: input.selection,
            userId: ctx.identity.id,
            workspace: ctx.workspace,
            projectId: ctx.chat.projectId,
            current: ctx.chat,
          })
        : selection.none;
      await ctx.db.update(chats).set(worker).where(eq(chats.id, ctx.chat.id));
      await announceChatChange(ctx.kv, await chatAudience(ctx.db, ctx.chat, ctx.workspace), {
        id: ctx.chat.id,
        workspaceId: ctx.workspace.id,
      });
    }),

  /**
   * Sets how the chat's replies are formatted (`openui`: Rich UI, `markdown`: Markdown only), or
   * follows the workspace default again (`null`). Managers only; every member of the chat's
   * audience sees the change and its next turns use it.
   */
  setResponseFormat: managedChatProcedure
    .input(z.object({ responseFormat: responseFormatSchema.nullable() }))
    .mutation(async ({ ctx, input }) => {
      await ctx.db
        .update(chats)
        .set({ responseFormat: input.responseFormat })
        .where(eq(chats.id, ctx.chat.id));
      await announceChatChange(ctx.kv, await chatAudience(ctx.db, ctx.chat, ctx.workspace), {
        id: ctx.chat.id,
        workspaceId: ctx.workspace.id,
      });
    }),

  /**
   * Stores the owner's signed standing grant (`toolGrantStatement`) for the chat's current Worker
   * selection. `workerId`/`directory` are what the owner's browser signed; a selection that changed
   * since is refused (`CONFLICT`). Workers verify the signature before any Read. Owner only.
   */
  setWorkerGrant: managedChatProcedure
    .input(
      z.object({
        workerId: workerIdSchema,
        directory: z.string().max(4096),
        grant: chatWorkerGrantSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const selection = requireWorkerSelection(ctx.workerSelection);
      selection.requireConfigurationAuthority(ctx.workspace, ctx.identity.id);
      const worker = selection.attachGrant(ctx.chat, input);
      // Compare-and-set against the selection the grant was attached to.
      const updated = await ctx.db
        .update(chats)
        .set({ workerGrant: worker.workerGrant })
        .where(
          and(
            eq(chats.id, ctx.chat.id),
            eq(chats.workerId, input.workerId),
            eq(chats.workerDirectory, input.directory),
            sql`${chats.workerExecutionTarget} is not distinct from ${ctx.chat.workerExecutionTarget}`,
            sql`${chats.workerGrant} is not distinct from ${ctx.chat.workerGrant ? JSON.stringify(ctx.chat.workerGrant) : null}::jsonb`,
          ),
        )
        .returning({ id: chats.id });
      if (updated.length === 0) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "The Worker selection changed; authorize it again.",
        });
      }
      await announceChatChange(ctx.kv, await chatAudience(ctx.db, ctx.chat, ctx.workspace), {
        id: ctx.chat.id,
        workspaceId: ctx.workspace.id,
      });
    }),

  /**
   * Changes who sees the chat. Creator only. Every audience change comes with the next key epoch
   * bound to the new audience (`keys.rotate`); widening also wraps every older epoch to the added
   * readers (`keys.wraps`). An ACP chat also needs its next signed binding (`acpBinding`) for the
   * new audience, stored in the same transaction so its Worker never sees the two disagree.
   */
  setScope: chatProcedure
    .input(
      z.object({
        scope: chatScopeSchema,
        members: z.array(userIdSchema).max(MAX_CHAT_MEMBERS).optional(),
        keys: z
          .object({
            rotate: chatKeyInputSchema.optional(),
            wraps: z.array(wrapInputSchema).max(MAX_CHAT_WRAPS),
          })
          .optional(),
        acpBinding: acpSignedBindingInputSchema.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const before = await chatAudience(ctx.db, ctx.chat, ctx.workspace);
      const acpSession = ctx.acpChat ? await ctx.acpChat.sessionForChat(ctx.db, ctx.chat.id) : null;
      if (!acpSession && input.acpBinding) invalidSealedContent();
      const chat = await ctx.db.transaction(async (tx) => {
        const workspace = await lockWorkspace(tx, ctx.workspace.id);
        const locked = await lockChat(tx, ctx.chat.id);
        await changeChatScope(tx, locked, workspace, ctx.identity.id, input, ctx.secrets);
        const next = { ...locked, scope: input.scope };
        if (acpSession) {
          if (!input.acpBinding) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Sign the agent Session's new audience.",
            });
          }
          if (!ctx.acpChat) {
            throw new TRPCError({
              code: "INTERNAL_SERVER_ERROR",
              message: "Agent Sessions are not wired.",
            });
          }
          // The binding must name exactly the new audience: the picked members for a shared
          // chat, nobody otherwise (what `bindingAudience` derived inline before extraction).
          const applied = await ctx.acpChat.verifyAndApplyNextBinding(tx, {
            chatId: next.id,
            chat: { id: next.id, e2eeId: next.e2eeId, userId: next.userId },
            scope: next.scope,
            members: next.scope === "shared" ? await chatMemberIds(tx, next.id) : [],
            binding: input.acpBinding,
          });
          if (!applied) {
            throw new TRPCError({
              code: "CONFLICT",
              message: "The Session binding changed meanwhile.",
            });
          }
        }
        return next;
      });
      const after = await chatAudience(ctx.db, chat, ctx.workspace);
      await announceChatChange(ctx.kv, [...before, ...after], {
        id: chat.id,
        workspaceId: ctx.workspace.id,
      });
      if (acpSession) {
        await ctx.acpChat?.announceChange(ctx.db, ctx.kv, chat, ctx.workspace);
        await ctx.notifyChatWorkers?.(ctx.kv, [acpSession.workerId], "acp-warm");
      }
    }),

  /**
   * Replaces the sealed title (sealed to the current, non-stale epoch). Managers, and readers of
   * ACP chats, whose rename then wins over the agent's titles.
   */
  rename: chatActorProcedure
    .input(z.object({ sealedTitle: sealedBoxSchema(MAX_SEALED_TITLE_BYTES) }))
    .mutation(async ({ ctx, input }) => {
      validateChatBox(input.sealedTitle, ctx.chat.keyEpoch);
      const updated = await ctx.db
        .update(chats)
        .set({
          sealedTitle: toBuffer(input.sealedTitle.box),
          sealedTitleEpoch: input.sealedTitle.epoch,
        })
        .where(
          and(
            eq(chats.id, ctx.chat.id),
            eq(chats.keyEpoch, input.sealedTitle.epoch),
            eq(chats.rekey, false),
          ),
        )
        .returning({ id: chats.id });
      // A rotation or revocation since the client sealed it.
      if (updated.length === 0) invalidSealedContent();
      if (ctx.acpSession) {
        await ctx.acpChat?.markUserTitled(ctx.db, ctx.chat.id);
      }
      await announceChatChange(ctx.kv, await chatAudience(ctx.db, ctx.chat, ctx.workspace), {
        id: ctx.chat.id,
        workspaceId: ctx.workspace.id,
      });
    }),

  /** Pins or unpins the chat for everyone who sees it. Managers, and readers of ACP chats. */
  setPinned: chatActorProcedure
    .input(z.object({ pinned: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      await ctx.db
        .update(chats)
        .set({ pinnedAt: input.pinned ? new Date() : null })
        .where(eq(chats.id, ctx.chat.id));
      await announceChatChange(ctx.kv, await chatAudience(ctx.db, ctx.chat, ctx.workspace), {
        id: ctx.chat.id,
        workspaceId: ctx.workspace.id,
      });
    }),

  /**
   * Deletes the chat with everything hanging off it (messages, capsules, keys, wraps, members, its
   * ACP session, commands and interactions) in one statement. Managers, and readers of ACP chats.
   * For an ACP chat, `acp` carries the deleter's signed `close` (or, with `deleteInAgent` and an
   * agent that supports it, `delete`) of the agent session, which outlives the chat.
   */
  delete: chatActorProcedure
    .input(z.object({ acp: acpDeletionInput.optional() }))
    .mutation(async ({ ctx, input }) => {
      const audience = await chatAudience(ctx.db, ctx.chat, ctx.workspace);
      const { acpSession } = ctx;
      const { enqueued } = await ctx.db.transaction(async (tx) => {
        let enqueued = false;
        if (acpSession && input.acp) {
          // The agent-runtime handles `chat.deleted` after commit (queue the signed
          // close/delete for the Worker and wake it); the snapshot rides the payload because
          // the session row cascades away with the chat. See `deletion.ts`.
          await enqueue(tx, {
            type: CHAT_DELETED_JOB,
            payload: chatDeletedPayload(
              { id: ctx.chat.id, e2eeId: ctx.chat.e2eeId, userId: ctx.chat.userId },
              acpSession,
              ctx.identity.id,
              input.acp,
            ),
            dedupeKey: `${CHAT_DELETED_JOB}:${ctx.chat.id}`,
          });
          enqueued = true;
        }
        // The chat's telemetry requests cascade with it; their blobs and nodes are collected by
        // the workspace's `telemetry:gc` job, queued in this transaction. The existence check
        // reads the observability-owned table by name, as the agent-runtime usage reads do for
        // Gateway tables: chatroom never imports the observability package.
        const [telemetry] = await tx.execute<{ one: number }>(
          sql`select 1 as one from telemetry_requests where chat_id = ${ctx.chat.id} limit 1`,
        );
        await tx.delete(chats).where(eq(chats.id, ctx.chat.id));
        if (telemetry) {
          await enqueue(tx, {
            type: TELEMETRY_GC_JOB,
            payload: { workspaceId: ctx.workspace.id },
            dedupeKey: `${TELEMETRY_GC_JOB}:${ctx.workspace.id}`,
          });
          enqueued = true;
        }
        return { enqueued };
      });
      if (enqueued) await wakeJobRunners(ctx.bus);
      await announceChatChange(ctx.kv, audience, {
        id: ctx.chat.id,
        workspaceId: ctx.workspace.id,
      });
    }),

  ...generationProcedures,
});
