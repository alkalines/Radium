import { TRPCError } from "@trpc/server";
import type {
  AcpChatE2ee,
  AcpCommandKind,
  AcpSignedBinding,
  AcpSignedCommandInput,
} from "contracts/acp/contract";
import { and, eq } from "drizzle-orm";
import { acpBindingStatement, acpCommandStatement, toBase64Url, utf8, verify } from "radium-crypto";

import { chatMemberIds, chatProcedure, type ChatWorkspace } from "chatroom/chats/access";
import { chatAudience } from "chatroom/chats/audience";
import { chatKeyIsStale } from "chatroom/chats/keys";
import { toBuffer } from "platform/db/bytes";
import { newId } from "platform/db/id";
import { acpCommands, type AcpSessionRow, acpSessions } from "../db/schema/acp";
import { type ChatRow, chats } from "platform/db/schema/chats";
import { workspaces } from "platform/db/schema/workspaces";
import { activeIdentity } from "platform/e2ee/policy";
import { invalidate, type InvalidationKey } from "platform/live/invalidations";
import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import { certifiedWorkerKeys } from "../workers/keys";

/*
 * ACP authorization and the sealed-command boundary (docs/deprecated/ACP/Transport.md, docs/deprecated/E2EE/Data.md
 * "ACP"). The server stores and relays what browsers and Workers seal and sign; the checks here
 * reject malformed or mis-attributed input early, while the paired Worker verifies every signature
 * itself before acting.
 */

/** The ACP session of a chat, if the chat is an ACP chat. */
export async function findAcpSession(db: Database, chatId: string): Promise<AcpSessionRow | null> {
  const [row] = await db.select().from(acpSessions).where(eq(acpSessions.chatId, chatId));
  return row ?? null;
}

/**
 * A signed-in reader of an ACP chat. Adds `ctx.session` (its `acp_sessions` row) on top of
 * {@link chatProcedure}'s `ctx.chat`/`ctx.workspace`. Viewing is control: anyone who can read the
 * chat may prompt, stop, configure and answer (docs/deprecated/ACP.md "Who can use it"). Chats that are not
 * ACP chats answer `NOT_FOUND` like invisible ones.
 */
export const acpChatProcedure = chatProcedure.use(async ({ ctx, next }) => {
  const session = await findAcpSession(ctx.db, ctx.chat.id);
  if (!session) throw new TRPCError({ code: "NOT_FOUND", message: "Agent Session not found." });
  return next({ ctx: { session } });
});

/**
 * An ACP chat served by the calling Worker, with its chat row and workspace, in one statement.
 * Chats bound to another Worker look missing.
 */
export async function machineChat(
  db: Database,
  workerId: string,
  chatId: string,
): Promise<{ session: AcpSessionRow; chat: ChatRow; workspace: ChatWorkspace }> {
  const [found] = await db
    .select({
      session: acpSessions,
      chat: chats,
      workspace: { id: workspaces.id, ownerId: workspaces.ownerId, keyEpoch: workspaces.keyEpoch },
    })
    .from(acpSessions)
    .innerJoin(chats, eq(chats.id, acpSessions.chatId))
    .innerJoin(workspaces, eq(workspaces.id, chats.workspaceId))
    .where(and(eq(acpSessions.chatId, chatId), eq(acpSessions.workerId, workerId)));
  if (!found) throw new TRPCError({ code: "NOT_FOUND", message: "Agent Session not found." });
  return found;
}

/** Every ACP refusal of a malformed or unverifiable signature looks the same. */
export function invalidSignature(): never {
  throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid signature." });
}

/** A signature by `userId`'s active identity, which must be `signerKeyId`. */
export async function verifyUserSignature(
  db: Database,
  input: { userId: string; signerKeyId: string; message: Uint8Array; signature: Uint8Array },
): Promise<void> {
  const identity = await activeIdentity(db, input.userId);
  if (
    !identity ||
    identity.keyId !== input.signerKeyId ||
    !(await verify(identity.signingPublicKey, input.message, input.signature))
  ) {
    invalidSignature();
  }
}

/**
 * The Worker's keys while the owner's newest roster certifies it. Commands are sealed to these
 * keys, so an uncertified (unpaired, revoked, re-paired) Worker gets none.
 */
export async function requireCertifiedWorker(
  db: Database,
  workspace: { id: string; keyEpoch: number | null },
  workerId: string,
): Promise<void> {
  if (!(await certifiedWorkerKeys(db, workspace, workerId))) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "This Worker is not paired. Certify it in Settings → Workers first.",
    });
  }
}

/** Checks that the issuer `userId` signed a command; `chatId` is the statement's chat (or ""). */
export async function verifySignedCommand(
  db: Database,
  input: {
    workspaceId: string;
    workerId: string;
    chatId: string;
    kind: AcpCommandKind | "import";
    userId: string;
    signed: AcpSignedCommandInput;
  },
): Promise<void> {
  await verifyUserSignature(db, {
    userId: input.userId,
    signerKeyId: input.signed.signerKeyId,
    signature: input.signed.signature,
    message: acpCommandStatement({
      workspaceId: input.workspaceId,
      workerId: input.workerId,
      chatId: input.chatId,
      kind: input.kind,
      clientId: input.signed.clientId,
      payload: input.signed.payload,
    }),
  });
}

/**
 * Stores a verified signed command for its Worker in the caller's transaction. The signed
 * `clientId` is the idempotency key per Worker: a retry returns the stored command, and another
 * user's command under the same key is refused. Callers notify the Worker after commit.
 */
export async function insertCommand(
  tx: Database,
  input: {
    workspaceId: string;
    workerId: string;
    chatId: string | null;
    kind: AcpCommandKind;
    agentId?: string;
    signed: AcpSignedCommandInput;
    byUserId: string;
    target?: Record<string, unknown>;
    forkTargetChatId?: string;
  },
): Promise<{ id: string; created: boolean }> {
  const [inserted] = await tx
    .insert(acpCommands)
    .values({
      id: newId(),
      workspaceId: input.workspaceId,
      workerId: input.workerId,
      chatId: input.chatId,
      kind: input.kind,
      agentId: input.agentId ?? null,
      clientId: input.signed.clientId,
      payload: toBuffer(input.signed.payload),
      signature: toBuffer(input.signed.signature),
      signerKeyId: input.signed.signerKeyId,
      target: input.target ?? null,
      forkTargetChatId: input.forkTargetChatId ?? null,
      byUserId: input.byUserId,
      status: "pending",
    })
    .onConflictDoNothing()
    .returning({ id: acpCommands.id });
  if (inserted) return { id: inserted.id, created: true };

  const [existing] = await tx
    .select({ id: acpCommands.id, byUserId: acpCommands.byUserId, kind: acpCommands.kind })
    .from(acpCommands)
    .where(
      and(
        eq(acpCommands.workerId, input.workerId),
        eq(acpCommands.clientId, input.signed.clientId),
      ),
    );
  if (!existing || existing.byUserId !== input.byUserId || existing.kind !== input.kind) {
    throw new TRPCError({ code: "CONFLICT", message: "This command id is already in use." });
  }
  return { id: existing.id, created: false };
}

/**
 * The signed binding of a session as clients and Workers read it, or `null` before the first.
 * Takes only the binding columns, so the `chat.deleted` handler's snapshot serves as well as a row.
 */
export function storedBinding(
  session: Pick<
    AcpSessionRow,
    "bindingVersion" | "bindingScope" | "bindingMembers" | "bindingSignerKeyId" | "bindingSignature"
  >,
): AcpSignedBinding | null {
  if (
    session.bindingVersion === null ||
    session.bindingScope === null ||
    session.bindingSignature === null ||
    session.bindingSignerKeyId === null
  ) {
    return null;
  }
  return {
    version: session.bindingVersion,
    scope: session.bindingScope,
    members: session.bindingMembers ?? [],
    signerKeyId: session.bindingSignerKeyId,
    signature: toBase64Url(session.bindingSignature),
  };
}

/** Who bound the session id, as Workers verify it before reopening (proof columns only). */
export function storedSessionProof(
  session: Pick<
    AcpSessionRow,
    "sessionProofKind" | "sessionProofSignerKeyId" | "sessionProofSignature"
  >,
): AcpChatE2ee["sessionProof"] {
  if (session.sessionProofKind === null || session.sessionProofSignature === null) return null;
  const signature = toBase64Url(session.sessionProofSignature);
  return session.sessionProofKind === "worker"
    ? { kind: "worker", signature }
    : { kind: "import", signerKeyId: session.sessionProofSignerKeyId ?? "", signature };
}

/** E2EE facts a paired Worker verifies before acting on a chat. */
export async function chatE2ee(
  db: Database,
  session: AcpSessionRow,
  chat: ChatRow,
  workspace: ChatWorkspace,
): Promise<AcpChatE2ee> {
  return {
    e2eeId: chat.e2eeId,
    keyEpoch: chat.keyEpoch,
    rekey: await chatKeyIsStale(db, chat, workspace),
    creatorUserId: chat.userId,
    binding: storedBinding(session),
    sessionProof: storedSessionProof(session),
  };
}

/**
 * Checks the next binding of an ACP chat: version one above the stored one, signed by the chat's
 * creator over the session's fields and exactly the audience the chat will have (`scope`, picked
 * `members`). Returns the columns to store.
 */
export async function verifyNextBinding(
  db: Database,
  input: {
    session: AcpSessionRow;
    chat: Pick<ChatRow, "id" | "e2eeId" | "userId">;
    scope: ChatRow["scope"];
    members: string[];
    binding: {
      version: number;
      scope: ChatRow["scope"];
      members: string[];
      signerKeyId: string;
      signature: Uint8Array;
    };
  },
) {
  const { session, chat, binding } = input;
  const expected = [...input.members].sort();
  const signed = [...new Set(binding.members)].sort();
  if (
    binding.version !== (session.bindingVersion ?? 0) + 1 ||
    binding.scope !== input.scope ||
    signed.length !== binding.members.length ||
    signed.length !== expected.length ||
    signed.some((member, index) => member !== expected[index])
  ) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid Session binding." });
  }
  await verifyUserSignature(db, {
    userId: chat.userId,
    signerKeyId: binding.signerKeyId,
    signature: binding.signature,
    message: acpBindingStatement({
      workspaceId: session.workspaceId,
      chatId: chat.id,
      chatE2eeId: chat.e2eeId,
      creatorUserId: chat.userId,
      workerId: session.workerId,
      agentId: session.agentId,
      profile: session.profile,
      backend: session.backend,
      cwd: session.cwd,
      scope: binding.scope,
      members: binding.members,
      version: binding.version,
    }),
  });
  return {
    bindingVersion: binding.version,
    bindingScope: binding.scope,
    bindingMembers: signed,
    bindingSignerKeyId: binding.signerKeyId,
    bindingSignature: toBuffer(binding.signature),
  };
}

/**
 * Checks an owner's import proof for a session id bound without a Worker proof (an indexed agent
 * session opened in Radium): their signature over `acpCommandStatement` with kind `import`,
 * clientId the session id and payload the UTF-8 agent id.
 */
export async function verifyImportProof(
  db: Database,
  input: {
    session: AcpSessionRow;
    ownerId: string;
    proof: { signerKeyId: string; signature: Uint8Array };
  },
): Promise<void> {
  const { session } = input;
  if (!session.sessionId) invalidSignature();
  await verifyUserSignature(db, {
    userId: input.ownerId,
    signerKeyId: input.proof.signerKeyId,
    signature: input.proof.signature,
    message: acpCommandStatement({
      workspaceId: session.workspaceId,
      workerId: session.workerId,
      chatId: session.chatId,
      kind: "import",
      clientId: session.sessionId,
      payload: utf8(session.agentId),
    }),
  });
}

/** The audience a binding must name for `chat` as it is now. */
export async function bindingAudience(
  db: Database,
  chat: Pick<ChatRow, "id" | "scope">,
): Promise<string[]> {
  return chat.scope === "shared" ? chatMemberIds(db, chat.id) : [];
}

/** Query keys of one ACP chat that its readers refetch after a lifecycle change. */
export function acpSessionKeys(chatId: string): InvalidationKey[] {
  return [
    { path: ["acp"], input: { chatId } },
    { path: ["chats", "get"], input: { chatId } },
    { path: ["usage", "chatCost"], input: { chatId } },
  ];
}

/**
 * Tells the chat's readers to refetch its ACP state, and the workspace's chat lists when a turn
 * boundary changed the chat row. Call after commit.
 */
export async function announceAcpChange(
  db: Database,
  kv: Kv,
  chat: Pick<ChatRow, "id" | "userId" | "scope" | "workspaceId">,
  workspace: { id: string; ownerId: string },
  options: { lists?: boolean } = {},
): Promise<void> {
  const keys = acpSessionKeys(chat.id);
  if (options.lists) {
    keys.push(
      { path: ["chats", "list"], input: { workspace: chat.workspaceId } },
      { path: ["chats", "listPinned"], input: { workspace: chat.workspaceId } },
    );
  }
  await invalidate(kv, await chatAudience(db, chat, workspace), keys);
}
