import { TRPCError } from "@trpc/server";
import type { ChatScope } from "contracts/chatroom/chat";
import { bytesField, keyIdSchema } from "contracts/e2ee/account";
import {
  CHAT_KEY_EPOCH_WINDOW,
  chatKeyInputSchema,
  type ChatKeyInput,
  chatKeysResultSchema,
  type ChatKeysSetup,
  chatWrapRowSchema,
  MAX_CHAT_WRAPS,
  type WrapInput,
  wrapInputSchema,
} from "contracts/e2ee/chat-keys";
import { positiveIntSchema, userIdSchema } from "contracts/e2ee/keys";
import { and, asc, desc, eq, gt, inArray, lt, or, sql } from "drizzle-orm";
import {
  chatKeyBindingStatement,
  chatKeyStatement,
  ENCRYPTION_PUBLIC_KEY_BYTES,
  equalBytes,
  SIGNATURE_BYTES,
  toBase64Url,
  verify,
} from "radium-crypto";
import { z } from "zod";

import { toBuffer } from "platform/db/bytes";
import { newId } from "platform/db/id";
import {
  type ChatRow,
  chats,
  e2eeChatKeys,
  type E2eeChatKeyRow,
  e2eeChatKeyWraps,
  type E2eeChatKeyWrapRow,
} from "platform/db/schema/chats";
import { e2eeIdentities, e2eeWorkspaceEpochs, e2eeWorkspaceGrants } from "platform/db/schema/e2ee";
import { workspaceMembers } from "platform/db/schema/workspaces";
import type { SecretStore } from "platform/secrets/store";

import { releaseChatCustody } from "./custody";
import {
  activeIdentities,
  activeIdentity,
  invalidKeys,
  lockWorkspace,
  workspaceUsers,
} from "platform/e2ee/policy";
import type { Database } from "platform/ports/types";
import { ownedWorkspaceProcedure } from "platform/workspaces/procedures";
import {
  authorizeChat,
  chatMemberIds,
  chatProcedure,
  type ChatWorkspace,
  setChatMembers,
} from "./access";

/*
 * Chat key epochs, wraps and their authority (docs/deprecated/E2EE/Keys.md "Chats"). The server never holds
 * a chat seed: it checks that epochs are signed and bound by the right identity, that wraps target
 * exactly the chat's audience, and decides which epoch new content may be sealed to.
 */

/**
 * The raw audience a `bindingSignature` covers: chat id, scope, creator and the declared picked
 * members (not filtered by current workspace membership). Members only matter for `shared`.
 */
export type ChatBindingPolicy = {
  chat: string;
  scope: ChatScope;
  creatorId: string;
  members: string[];
};

/** Whether `supplied` is exactly the canonical member list a binding for `policy` signed. */
function bindingMembersMatch(policy: ChatBindingPolicy, supplied: string[] | null | undefined) {
  if (policy.scope !== "shared") return !supplied || supplied.length === 0;
  const expected = [...new Set(policy.members)].sort();
  return (
    !!supplied &&
    supplied.length === expected.length &&
    supplied.every((member, index) => member === expected[index])
  );
}

async function currentBindingPolicy(db: Database, chat: ChatRow): Promise<ChatBindingPolicy> {
  return {
    chat: chat.id,
    scope: chat.scope,
    creatorId: chat.userId,
    members: await chatMemberIds(db, chat.id),
  };
}

function verifyChatBinding(
  signingPublicKey: Uint8Array,
  workspaceId: string,
  e2eeId: string,
  key: { epoch: number; keyId: string; suite: number; publicKey: Uint8Array },
  bindingSignature: Uint8Array,
  policy: ChatBindingPolicy,
): Promise<boolean> {
  return verify(
    signingPublicKey,
    chatKeyBindingStatement({
      chatId: policy.chat,
      workspaceId,
      chatE2eeId: e2eeId,
      epoch: key.epoch,
      keyId: key.keyId,
      suite: key.suite,
      publicKey: key.publicKey,
      scope: policy.scope,
      creatorId: policy.creatorId,
      members: policy.members,
    }),
    bindingSignature,
  );
}

async function chatKeyRow(db: Database, chatId: string, epoch: number) {
  const [row] = await db
    .select()
    .from(e2eeChatKeys)
    .where(and(eq(e2eeChatKeys.chatId, chatId), eq(e2eeChatKeys.epoch, epoch)));
  return row;
}

/**
 * Whether a workspace chat's current key epoch predates the workspace's current key epoch: a
 * rotation (a member's removal) leaves earlier workspace keys able to open it, so the next write
 * needs a fresh chat epoch.
 */
export async function chatPredatesWorkspaceKey(
  db: Database,
  chat: ChatRow,
  workspace: ChatWorkspace,
): Promise<boolean> {
  if (chat.scope !== "workspace" || workspace.keyEpoch === null) return false;
  const [row] = await db
    .select({ older: sql<boolean>`${e2eeChatKeys.createdAt} < ${e2eeWorkspaceEpochs.createdAt}` })
    .from(e2eeChatKeys)
    .innerJoin(
      e2eeWorkspaceEpochs,
      and(
        eq(e2eeWorkspaceEpochs.workspaceId, workspace.id),
        eq(e2eeWorkspaceEpochs.epoch, workspace.keyEpoch),
      ),
    )
    .where(and(eq(e2eeChatKeys.chatId, chat.id), eq(e2eeChatKeys.epoch, chat.keyEpoch)));
  return row?.older ?? false;
}

/** A recipient lost access (`rekey`) or the workspace key rotated since the current epoch. */
export async function chatKeyIsStale(
  db: Database,
  chat: ChatRow,
  workspace: ChatWorkspace,
): Promise<boolean> {
  return chat.rekey || (await chatPredatesWorkspaceKey(db, chat, workspace));
}

/**
 * Whether a stored epoch may receive new content: suite 1, an original signature by the recorded
 * signer's ACTIVE identity, a signer who can still read the chat, and a binding over the chat id
 * and its CURRENT audience whose stored member list matches. Anything else is read-only history
 * that a rotation must replace.
 */
export async function chatEpochIsBound(
  db: Database,
  chat: ChatRow,
  workspace: ChatWorkspace,
  key: E2eeChatKeyRow,
): Promise<boolean> {
  if (
    key.chatId !== chat.id ||
    key.suite !== 1 ||
    key.publicKey.byteLength !== ENCRYPTION_PUBLIC_KEY_BYTES ||
    !key.signature ||
    !key.signerKeyId ||
    !key.signerUserId ||
    !key.bindingSignature
  ) {
    return false;
  }
  const [signer] = await db
    .select()
    .from(e2eeIdentities)
    .where(eq(e2eeIdentities.keyId, key.signerKeyId));
  if (!signer || signer.userId !== key.signerUserId || signer.status !== "active") return false;
  const original = await verify(
    signer.signingPublicKey,
    chatKeyStatement({
      workspaceId: workspace.id,
      chatE2eeId: chat.e2eeId,
      epoch: key.epoch,
      keyId: key.keyId,
      suite: key.suite,
      publicKey: key.publicKey,
    }),
    key.signature,
  );
  if (!original || !(await authorizeChat(db, chat.id, key.signerUserId))) return false;
  const policy = await currentBindingPolicy(db, chat);
  return (
    bindingMembersMatch(policy, key.bindingMembers) &&
    (await verifyChatBinding(
      signer.signingPublicKey,
      workspace.id,
      chat.e2eeId,
      key,
      key.bindingSignature,
      policy,
    ))
  );
}

/**
 * Whether some current workspace user's active identity holds an owner-granted member key of the
 * current epoch. A no-recovery reset retires identities without rotating workspace keys, so the
 * existence of the epoch alone does not mean anyone can open what is sealed to it.
 */
async function workspaceMemberKeyAvailable(db: Database, workspace: ChatWorkspace) {
  if (workspace.keyEpoch === null) return false;
  const [row] = await db
    .select({ one: sql`1` })
    .from(e2eeWorkspaceGrants)
    .innerJoin(
      e2eeIdentities,
      and(
        eq(e2eeIdentities.userId, e2eeWorkspaceGrants.userId),
        eq(e2eeIdentities.status, "active"),
        eq(e2eeIdentities.keyId, e2eeWorkspaceGrants.recipientKeyId),
      ),
    )
    .where(
      and(
        eq(e2eeWorkspaceGrants.workspaceId, workspace.id),
        eq(e2eeWorkspaceGrants.epoch, workspace.keyEpoch),
        eq(e2eeWorkspaceGrants.purpose, "member"),
        eq(e2eeWorkspaceGrants.granterUserId, workspace.ownerId),
        or(
          eq(e2eeWorkspaceGrants.userId, workspace.ownerId),
          sql`exists (select 1 from ${workspaceMembers} where ${workspaceMembers.workspaceId} = ${workspace.id} and ${workspaceMembers.userId} = ${e2eeWorkspaceGrants.userId})`,
        ),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** The newest workspace wrap of one chat epoch. */
async function newestWorkspaceWrap(db: Database, chatId: string, chatEpoch: number) {
  const [row] = await db
    .select()
    .from(e2eeChatKeyWraps)
    .where(
      and(
        eq(e2eeChatKeyWraps.chatId, chatId),
        eq(e2eeChatKeyWraps.chatEpoch, chatEpoch),
        eq(e2eeChatKeyWraps.recipient, "workspace"),
      ),
    )
    .orderBy(desc(e2eeChatKeyWraps.workspaceEpoch))
    .limit(1);
  return row;
}

/**
 * The one unbound epoch a client may still pin: the creator continuing a chat made on a locked
 * device (epoch 1, no signer fields), still recoverable by its current recipients.
 */
async function ownUnsignedRootRecoverable(
  db: Database,
  chat: ChatRow,
  workspace: ChatWorkspace,
  key: E2eeChatKeyRow,
  userId: string,
): Promise<boolean> {
  if (
    userId !== chat.userId ||
    key.epoch !== 1 ||
    key.suite !== 1 ||
    key.publicKey.byteLength !== ENCRYPTION_PUBLIC_KEY_BYTES ||
    key.signature ||
    key.signerKeyId ||
    key.signerUserId ||
    key.bindingSignature ||
    key.bindingMembers ||
    !(await authorizeChat(db, chat.id, userId))
  ) {
    return false;
  }
  if (chat.scope === "workspace") {
    const wrap = await newestWorkspaceWrap(db, chat.id, key.epoch);
    return workspace.keyEpoch !== null && wrap?.workspaceEpoch === workspace.keyEpoch;
  }
  const identity = await activeIdentity(db, userId);
  if (!identity) return false;
  const [wrap] = await db
    .select({ recipient: e2eeChatKeyWraps.recipient, userId: e2eeChatKeyWraps.userId })
    .from(e2eeChatKeyWraps)
    .where(
      and(
        eq(e2eeChatKeyWraps.chatId, chat.id),
        eq(e2eeChatKeyWraps.chatEpoch, key.epoch),
        eq(e2eeChatKeyWraps.recipientKeyId, identity.keyId),
      ),
    );
  return wrap?.recipient === "identity" && wrap.userId === userId;
}

/** The exact recipient a client prepared one chat turn for. */
export type PinnedChatRecipient = {
  userId: string;
  e2eeId: string;
  epoch: number;
  publicKey: Uint8Array;
};

/** Public key new chat content (turns, titles) may be sealed to. */
export type ChatSealTarget = { epoch: number; keyId: string; publicKey: Uint8Array };

/**
 * The current public key for sealing NEW content, or `null` while the key is stale, a workspace
 * chat's member key is unavailable, or the current epoch is not bound. With a `pinned` recipient
 * (the key the client prepared a turn for) the current epoch must be exactly that key, and only
 * then may the creator's own unsigned epoch one be used. No secret material is involved.
 */
export async function currentChatPublicKey(
  db: Database,
  chat: ChatRow,
  workspace: ChatWorkspace,
  pinned?: PinnedChatRecipient,
): Promise<ChatSealTarget | null> {
  if (await chatKeyIsStale(db, chat, workspace)) return null;
  if (chat.scope === "workspace" && !(await workspaceMemberKeyAvailable(db, workspace))) {
    return null;
  }
  const key = await chatKeyRow(db, chat.id, chat.keyEpoch);
  if (
    !key ||
    (pinned &&
      (pinned.e2eeId !== chat.e2eeId ||
        pinned.epoch !== key.epoch ||
        !equalBytes(pinned.publicKey, key.publicKey)))
  ) {
    return null;
  }
  if (
    !(await chatEpochIsBound(db, chat, workspace, key)) &&
    !(pinned && (await ownUnsignedRootRecoverable(db, chat, workspace, key, pinned.userId)))
  ) {
    return null;
  }
  return { epoch: key.epoch, keyId: key.keyId, publicKey: key.publicKey };
}

/**
 * Validates a public epoch and its signatures against the signer `userId`'s active identity. A
 * `bindingSignature` must verify over `binding.policy` (the audience the epoch serves: the NEXT
 * scope and members when it comes with a scope change); `binding.required` demands one.
 */
export async function validateChatEpoch(
  db: Database,
  workspace: { id: string },
  e2eeId: string,
  epoch: ChatKeyInput,
  userId: string,
  binding?: { policy: ChatBindingPolicy; required: boolean },
): Promise<void> {
  if (
    !!epoch.signerKeyId !== !!epoch.signature ||
    (epoch.bindingSignature && !epoch.signature) ||
    (epoch.bindingMembers && !epoch.bindingSignature) ||
    (binding?.required && !epoch.bindingSignature)
  ) {
    invalidKeys();
  }
  if (!epoch.signerKeyId || !epoch.signature) return;
  const signer = await activeIdentity(db, userId);
  if (
    !signer ||
    signer.keyId !== epoch.signerKeyId ||
    !(await verify(
      signer.signingPublicKey,
      chatKeyStatement({
        workspaceId: workspace.id,
        chatE2eeId: e2eeId,
        epoch: epoch.epoch,
        keyId: epoch.keyId,
        suite: epoch.suite,
        publicKey: epoch.publicKey,
      }),
      epoch.signature,
    ))
  ) {
    invalidKeys();
  }
  if (
    epoch.bindingSignature &&
    !(
      binding &&
      bindingMembersMatch(binding.policy, epoch.bindingMembers) &&
      (await verifyChatBinding(
        signer.signingPublicKey,
        workspace.id,
        e2eeId,
        epoch,
        epoch.bindingSignature,
        binding.policy,
      ))
    )
  ) {
    invalidKeys();
  }
}

/**
 * Validates wrap recipients against the chat's audience: workspace wraps only for workspace
 * chats, sealed to the current workspace epoch's member key; identity wraps only to active
 * identities of current workspace users who are in the audience (creator and picked members still
 * in the workspace; anyone in the workspace for workspace chats). With `coverage`, every epoch in
 * `epochs` must reach the whole audience.
 */
export async function validateChatWraps(
  db: Database,
  chat: Pick<ChatRow, "id" | "userId" | "scope">,
  workspace: ChatWorkspace,
  members: string[],
  wraps: WrapInput[],
  epochs: number[],
  coverage = true,
): Promise<void> {
  if (wraps.length > MAX_CHAT_WRAPS) invalidKeys();
  const users = await workspaceUsers(db, workspace);
  const recipients = new Set([chat.userId, ...members].filter((id) => users.has(id)));
  const identities = await activeIdentities(
    db,
    wraps.flatMap((wrap) => (wrap.recipient === "identity" ? [wrap.userId] : [])),
  );
  let memberKeyId: string | undefined;
  if (workspace.keyEpoch !== null && wraps.some((wrap) => wrap.recipient === "workspace")) {
    const [row] = await db
      .select({ memberKeyId: e2eeWorkspaceEpochs.memberKeyId })
      .from(e2eeWorkspaceEpochs)
      .where(
        and(
          eq(e2eeWorkspaceEpochs.workspaceId, workspace.id),
          eq(e2eeWorkspaceEpochs.epoch, workspace.keyEpoch),
        ),
      );
    memberKeyId = row?.memberKeyId;
  }

  for (const wrap of wraps) {
    if (!epochs.includes(wrap.chatEpoch)) invalidKeys();
    if (wrap.recipient === "workspace") {
      if (
        chat.scope !== "workspace" ||
        wrap.workspaceEpoch !== workspace.keyEpoch ||
        memberKeyId === undefined ||
        wrap.recipientKeyId !== memberKeyId
      ) {
        invalidKeys();
      }
    } else if (
      (chat.scope !== "workspace" && !recipients.has(wrap.userId)) ||
      !users.has(wrap.userId) ||
      identities.get(wrap.userId)?.keyId !== wrap.recipientKeyId
    ) {
      invalidKeys();
    }
  }
  if (!coverage) return;
  for (const epoch of epochs) {
    const covered =
      chat.scope === "workspace"
        ? wraps.some(
            (wrap) =>
              wrap.chatEpoch === epoch &&
              wrap.recipient === "workspace" &&
              wrap.workspaceEpoch === workspace.keyEpoch,
          )
        : [...recipients].every((userId) =>
            wraps.some(
              (wrap) =>
                wrap.chatEpoch === epoch && wrap.recipient === "identity" && wrap.userId === userId,
            ),
          );
    if (!covered) invalidKeys();
  }
}

/**
 * Stores validated wraps; returns how many were written. A wrap for an existing recipient key of
 * the same epoch is replaced only when the writer is the chat creator or the workspace owner, so
 * another reader's junk can neither overwrite nor shadow a trusted wrap.
 */
export async function insertChatWraps(
  tx: Database,
  chat: Pick<ChatRow, "id" | "userId">,
  workspace: ChatWorkspace,
  wraps: WrapInput[],
  writerId: string,
): Promise<number> {
  if (wraps.length === 0) return 0;
  const trusted = writerId === chat.userId || writerId === workspace.ownerId;
  const insert = tx.insert(e2eeChatKeyWraps).values(
    wraps.map((wrap) => ({
      id: newId(),
      chatId: chat.id,
      workspaceId: workspace.id,
      chatEpoch: wrap.chatEpoch,
      recipient: wrap.recipient,
      userId: wrap.recipient === "identity" ? wrap.userId : null,
      workspaceEpoch: wrap.recipient === "workspace" ? wrap.workspaceEpoch : null,
      recipientKeyId: wrap.recipientKeyId,
      sealed: toBuffer(wrap.sealed),
    })),
  );
  const target = [
    e2eeChatKeyWraps.chatId,
    e2eeChatKeyWraps.chatEpoch,
    e2eeChatKeyWraps.recipientKeyId,
  ];
  const written = trusted
    ? await insert
        .onConflictDoUpdate({
          target,
          set: {
            recipient: sql`excluded.recipient`,
            userId: sql`excluded.user_id`,
            workspaceEpoch: sql`excluded.workspace_epoch`,
            sealed: sql`excluded.sealed`,
          },
        })
        .returning({ id: e2eeChatKeyWraps.id })
    : await insert.onConflictDoNothing({ target }).returning({ id: e2eeChatKeyWraps.id });
  return written.length;
}

/** Inserts a validated epoch; the signer is recorded only for a signed one. */
export async function insertChatEpoch(
  tx: Database,
  chatId: string,
  epoch: ChatKeyInput,
  userId: string,
): Promise<void> {
  await tx.insert(e2eeChatKeys).values({
    id: newId(),
    chatId,
    epoch: epoch.epoch,
    keyId: epoch.keyId,
    suite: epoch.suite,
    publicKey: toBuffer(epoch.publicKey),
    signerUserId: epoch.signature ? userId : null,
    signerKeyId: epoch.signerKeyId ?? null,
    signature: epoch.signature ? toBuffer(epoch.signature) : null,
    bindingSignature: epoch.bindingSignature ? toBuffer(epoch.bindingSignature) : null,
    bindingMembers: epoch.bindingMembers ?? null,
  });
}

/**
 * Stores a new chat's first epoch and its wraps (covering the creator's audience). Creation can
 * not carry a binding (the client learns the chat id only now); the first write rotates to a
 * bound epoch.
 */
export async function insertChatKeysSetup(
  tx: Database,
  input: {
    chat: Pick<ChatRow, "id" | "userId" | "scope">;
    workspace: ChatWorkspace;
    members: string[];
    keys: ChatKeysSetup;
  },
): Promise<void> {
  const { chat, workspace, members, keys } = input;
  if (keys.epoch.epoch !== 1) invalidKeys();
  await validateChatEpoch(tx, workspace, keys.e2eeId, keys.epoch, chat.userId, {
    policy: { chat: chat.id, scope: chat.scope, creatorId: chat.userId, members },
    required: false,
  });
  await validateChatWraps(tx, chat, workspace, members, keys.wraps, [1]);
  await insertChatEpoch(tx, chat.id, keys.epoch, chat.userId);
  await insertChatWraps(tx, chat, workspace, keys.wraps, chat.userId);
}

/**
 * Creators may always rotate, and anyone may while the key is stale. Otherwise a reader may only
 * replace an epoch that is not bound (so nobody rotates a healthy chat to a key only they hold),
 * and the workspace owner one not signed by the creator or the owner.
 */
async function canRotateChatKey(
  db: Database,
  chat: ChatRow,
  workspace: ChatWorkspace,
  userId: string,
): Promise<boolean> {
  if (chat.userId === userId || (await chatKeyIsStale(db, chat, workspace))) return true;
  const current = await chatKeyRow(db, chat.id, chat.keyEpoch);
  if (!current) return false;
  const bound = await chatEpochIsBound(db, chat, workspace, current);
  if (userId === workspace.ownerId) {
    return !(
      bound &&
      (current.signerUserId === chat.userId || current.signerUserId === workspace.ownerId)
    );
  }
  return !bound;
}

/**
 * Locks the chat row and returns its current state, so key changes of one chat are serialized
 * (Convex OCC). `FOR NO KEY UPDATE` keeps inserts referencing the chat unblocked.
 */
export async function lockChat(tx: Database, chatId: string): Promise<ChatRow> {
  const [chat] = await tx.select().from(chats).where(eq(chats.id, chatId)).for("no key update");
  if (!chat) throw new TRPCError({ code: "NOT_FOUND", message: "Chat not found." });
  return chat;
}

/**
 * Creator-only scope and member change. Every actual audience change starts a fresh epoch signed
 * and bound to the NEXT scope and members (`keys.rotate`); widening also rewraps every historical
 * epoch to the added readers, and narrowing away from `workspace` deletes the workspace wraps.
 * Validation and writes share the caller's transaction.
 */
export async function changeChatScope(
  tx: Database,
  chat: ChatRow,
  workspace: ChatWorkspace,
  userId: string,
  input: {
    scope: ChatScope;
    members?: string[];
    keys?: { rotate?: ChatKeyInput; wraps: WrapInput[] };
  },
  secrets?: SecretStore,
): Promise<void> {
  if (chat.userId !== userId) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Only the chat creator can change its scope.",
    });
  }
  if (input.scope !== "shared" && input.members !== undefined) invalidKeys();
  const oldScope = chat.scope;
  const oldMembers = await chatMemberIds(tx, chat.id);
  const members =
    input.scope === "shared" ? (input.members ?? (oldScope === "shared" ? oldMembers : [])) : [];
  await setChatMembers(tx, chat, workspace, members);

  const next = { ...chat, scope: input.scope };
  const added =
    input.scope === "shared"
      ? members.filter(
          (id) => oldScope === "personal" || (oldScope === "shared" && !oldMembers.includes(id)),
        )
      : [];
  const widening = (input.scope === "workspace" && oldScope !== "workspace") || added.length > 0;
  const audienceChanged =
    input.scope !== oldScope ||
    (input.scope === "shared" &&
      (oldMembers.length !== members.length || oldMembers.some((id) => !members.includes(id))));
  if (audienceChanged && !input.keys?.rotate) invalidKeys();

  if (input.keys) {
    const epochs = Array.from({ length: chat.keyEpoch }, (_, index) => index + 1);
    const rotate = input.keys.rotate;
    if (rotate) {
      if (rotate.epoch !== chat.keyEpoch + 1 || !rotate.signature) invalidKeys();
      await validateChatEpoch(tx, workspace, chat.e2eeId, rotate, userId, {
        policy: { chat: chat.id, scope: input.scope, creatorId: chat.userId, members },
        required: true,
      });
    }
    const wraps = input.keys.wraps;
    await validateChatWraps(
      tx,
      next,
      workspace,
      members,
      wraps,
      rotate ? [...epochs, rotate.epoch] : epochs,
      false,
    );
    if (rotate) {
      await validateChatWraps(
        tx,
        next,
        workspace,
        members,
        wraps.filter((wrap) => wrap.chatEpoch === rotate.epoch),
        [rotate.epoch],
      );
    }
    if (widening) {
      if (input.scope === "workspace") {
        await validateChatWraps(
          tx,
          next,
          workspace,
          members,
          wraps.filter((wrap) => epochs.includes(wrap.chatEpoch)),
          epochs,
        );
      } else {
        for (const epoch of epochs) {
          for (const member of added) {
            if (
              !wraps.some(
                (wrap) =>
                  wrap.chatEpoch === epoch &&
                  wrap.recipient === "identity" &&
                  wrap.userId === member,
              )
            ) {
              invalidKeys();
            }
          }
        }
      }
    }
    if (rotate) await insertChatEpoch(tx, chat.id, rotate, userId);
    await insertChatWraps(tx, chat, workspace, wraps, userId);
    // Narrowing away from workspace scope must leave no wrap every member can open.
    if (oldScope === "workspace" && input.scope !== "workspace") {
      await tx
        .delete(e2eeChatKeyWraps)
        .where(
          and(eq(e2eeChatKeyWraps.chatId, chat.id), eq(e2eeChatKeyWraps.recipient, "workspace")),
        );
    }
    await tx
      .update(chats)
      .set({
        scope: input.scope,
        ...(rotate ? { keyEpoch: rotate.epoch, rekey: false } : {}),
      })
      .where(eq(chats.id, chat.id));
    if (rotate && secrets) {
      await releaseChatCustody(secrets, tx, {
        id: chat.id,
        workspaceId: workspace.id,
        e2eeId: chat.e2eeId,
        keyEpoch: rotate.epoch,
      });
    }
    return;
  }
  await tx.update(chats).set({ scope: input.scope }).where(eq(chats.id, chat.id));
}

function chatKeyOutput(row: E2eeChatKeyRow) {
  return {
    epoch: row.epoch,
    keyId: row.keyId,
    suite: row.suite,
    publicKey: toBase64Url(row.publicKey),
    signerUserId: row.signerUserId,
    signerKeyId: row.signerKeyId,
    signature: row.signature ? toBase64Url(row.signature) : null,
    bindingSignature: row.bindingSignature ? toBase64Url(row.bindingSignature) : null,
    bindingMembers: row.bindingMembers,
    createdAt: row.createdAt.getTime(),
  };
}

export function wrapOutput(row: E2eeChatKeyWrapRow) {
  return {
    id: row.id,
    chatEpoch: row.chatEpoch,
    recipient: row.recipient,
    userId: row.userId,
    workspaceEpoch: row.workspaceEpoch,
    recipientKeyId: row.recipientKeyId,
    sealed: toBase64Url(row.sealed),
  };
}

const STALE_WRAP_PAGE = 100;

export const chatKeyProcedures = {
  /**
   * Public epochs of a chat the caller can read (exactly `epoch` when given, else the newest
   * {@link CHAT_KEY_EPOCH_WINDOW}, ascending) with only the wraps the caller can use.
   */
  chatKeys: chatProcedure
    .input(z.object({ epoch: positiveIntSchema.optional() }))
    .output(chatKeysResultSchema)
    .query(async ({ ctx, input }) => {
      const { chat, workspace } = ctx;
      // Lazy custody release: converting an imported chat's sealed history on read is
      // idempotent and savepoint-wrapped (see chats/custody.ts); native chats return fast.
      await releaseChatCustody(ctx.secrets, ctx.db, {
        id: chat.id,
        workspaceId: workspace.id,
        e2eeId: chat.e2eeId,
        keyEpoch: chat.keyEpoch,
      });
      const epochs =
        input.epoch === undefined
          ? (
              await ctx.db
                .select()
                .from(e2eeChatKeys)
                .where(eq(e2eeChatKeys.chatId, chat.id))
                .orderBy(desc(e2eeChatKeys.epoch))
                .limit(CHAT_KEY_EPOCH_WINDOW)
            ).reverse()
          : await ctx.db
              .select()
              .from(e2eeChatKeys)
              .where(and(eq(e2eeChatKeys.chatId, chat.id), eq(e2eeChatKeys.epoch, input.epoch)));
      const wraps =
        epochs.length === 0
          ? []
          : await ctx.db
              .select()
              .from(e2eeChatKeyWraps)
              .where(
                and(
                  eq(e2eeChatKeyWraps.chatId, chat.id),
                  inArray(
                    e2eeChatKeyWraps.chatEpoch,
                    epochs.map((row) => row.epoch),
                  ),
                  or(
                    eq(e2eeChatKeyWraps.recipient, "workspace"),
                    eq(e2eeChatKeyWraps.userId, ctx.identity.id),
                  ),
                ),
              )
              .orderBy(asc(e2eeChatKeyWraps.chatEpoch));
      return {
        chat: chat.id,
        workspace: workspace.id,
        e2eeId: chat.e2eeId,
        keyEpoch: chat.keyEpoch,
        scope: chat.scope,
        creatorId: chat.userId,
        rekey: chat.rekey,
        workspaceKeyEpoch: workspace.keyEpoch,
        staleForWorkspace: await chatPredatesWorkspaceKey(ctx.db, chat, workspace),
        members: await chatMemberIds(ctx.db, chat.id),
        epochs: epochs.map(chatKeyOutput),
        wraps: wraps.map(wrapOutput),
      };
    }),

  /**
   * Starts the next epoch, bound to the chat's current audience and covering it, and clears
   * `rekey`. How a reader upgrades a read-only (unbound) epoch too; see {@link canRotateChatKey}.
   */
  rotateChatKey: chatProcedure
    .input(
      z.object({
        epoch: chatKeyInputSchema,
        wraps: z.array(wrapInputSchema).max(MAX_CHAT_WRAPS),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await ctx.db.transaction(async (tx) => {
        const workspace = await lockWorkspace(tx, ctx.workspace.id);
        const chat = await lockChat(tx, ctx.chat.id);
        if (input.epoch.epoch !== chat.keyEpoch + 1 || !input.epoch.signature) invalidKeys();
        if (!(await canRotateChatKey(tx, chat, workspace, ctx.identity.id))) invalidKeys();
        const policy = await currentBindingPolicy(tx, chat);
        await validateChatEpoch(tx, workspace, chat.e2eeId, input.epoch, ctx.identity.id, {
          policy,
          required: true,
        });
        await validateChatWraps(tx, chat, workspace, policy.members, input.wraps, [
          input.epoch.epoch,
        ]);
        await insertChatEpoch(tx, chat.id, input.epoch, ctx.identity.id);
        await insertChatWraps(tx, chat, workspace, input.wraps, ctx.identity.id);
        await tx
          .update(chats)
          .set({ keyEpoch: input.epoch.epoch, rekey: false })
          .where(eq(chats.id, chat.id));
        await releaseChatCustody(ctx.secrets, tx, {
          id: chat.id,
          workspaceId: workspace.id,
          e2eeId: chat.e2eeId,
          keyEpoch: input.epoch.epoch,
        });
      });
    }),

  /** Adds wraps for existing epochs to current audience members (a re-keyed member, a reset). */
  addChatKeyWraps: chatProcedure
    .input(z.object({ wraps: z.array(wrapInputSchema).max(MAX_CHAT_WRAPS) }))
    .mutation(async ({ ctx, input }) => {
      await ctx.db.transaction(async (tx) => {
        const workspace = await lockWorkspace(tx, ctx.workspace.id);
        const chat = await lockChat(tx, ctx.chat.id);
        await validateChatWraps(
          tx,
          chat,
          workspace,
          await chatMemberIds(tx, chat.id),
          input.wraps,
          Array.from({ length: chat.keyEpoch }, (_, index) => index + 1),
          false,
        );
        await insertChatWraps(tx, chat, workspace, input.wraps, ctx.identity.id);
      });
    }),

  /**
   * The creator certifies an epoch created on a locked device; an existing signature is never
   * replaced. A binding is accepted only for the current epoch, so an old key is never newly
   * certified for new content.
   */
  signChatKey: chatProcedure
    .input(
      z.object({
        epoch: positiveIntSchema,
        signerKeyId: keyIdSchema,
        signature: bytesField(SIGNATURE_BYTES),
        bindingSignature: bytesField(SIGNATURE_BYTES).optional(),
        bindingMembers: z.array(userIdSchema).max(1000).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await ctx.db.transaction(async (tx) => {
        const chat = await lockChat(tx, ctx.chat.id);
        const row = await chatKeyRow(tx, chat.id, input.epoch);
        if (
          chat.userId !== ctx.identity.id ||
          !row ||
          row.signature ||
          (input.bindingSignature && input.epoch !== chat.keyEpoch)
        ) {
          invalidKeys();
        }
        await validateChatEpoch(
          tx,
          ctx.workspace,
          chat.e2eeId,
          {
            epoch: row.epoch,
            keyId: row.keyId,
            suite: 1,
            publicKey: row.publicKey,
            signerKeyId: input.signerKeyId,
            signature: input.signature,
            bindingSignature: input.bindingSignature,
            bindingMembers: input.bindingMembers,
          },
          ctx.identity.id,
          { policy: await currentBindingPolicy(tx, chat), required: false },
        );
        await tx
          .update(e2eeChatKeys)
          .set({
            signerUserId: ctx.identity.id,
            signerKeyId: input.signerKeyId,
            signature: toBuffer(input.signature),
            bindingSignature: input.bindingSignature ? toBuffer(input.bindingSignature) : null,
            bindingMembers: input.bindingMembers ?? null,
          })
          .where(eq(e2eeChatKeys.id, row.id));
      });
    }),

  /**
   * Pages workspace wraps sealed to an epoch older than the workspace's current one, for the
   * owner's background rewrap after a rotation. Keyset on wrap id.
   */
  staleWorkspaceWraps: ownedWorkspaceProcedure
    .input(z.object({ cursor: z.string().max(64).nullable() }))
    .output(
      z.object({
        page: z.array(chatWrapRowSchema.extend({ chatId: z.string() })),
        isDone: z.boolean(),
        continueCursor: z.string().nullable(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const rows = await ctx.db
        .select()
        .from(e2eeChatKeyWraps)
        .where(
          and(
            eq(e2eeChatKeyWraps.workspaceId, ctx.workspace.id),
            eq(e2eeChatKeyWraps.recipient, "workspace"),
            lt(e2eeChatKeyWraps.workspaceEpoch, ctx.workspace.keyEpoch ?? 0),
            input.cursor === null ? undefined : gt(e2eeChatKeyWraps.id, input.cursor),
          ),
        )
        .orderBy(asc(e2eeChatKeyWraps.id))
        .limit(STALE_WRAP_PAGE + 1);
      const page = rows.slice(0, STALE_WRAP_PAGE);
      return {
        page: page.map((row) => ({ ...wrapOutput(row), chatId: row.chatId })),
        isDone: rows.length <= STALE_WRAP_PAGE,
        continueCursor: page.at(-1)?.id ?? null,
      };
    }),

  /**
   * Replaces stale workspace wraps with wraps to the current workspace epoch (same chat epoch).
   * A chat that left workspace scope just loses its stale wrap.
   */
  replaceWorkspaceWraps: ownedWorkspaceProcedure
    .input(
      z.object({
        replacements: z
          .array(z.object({ oldWrap: z.string().min(1).max(64), wrap: wrapInputSchema }))
          .max(STALE_WRAP_PAGE),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await ctx.db.transaction(async (tx) => {
        const workspace = await lockWorkspace(tx, ctx.workspace.id);
        for (const { oldWrap, wrap } of input.replacements) {
          const [old] = await tx
            .select()
            .from(e2eeChatKeyWraps)
            .where(eq(e2eeChatKeyWraps.id, oldWrap));
          if (
            !old ||
            old.workspaceId !== workspace.id ||
            old.recipient !== "workspace" ||
            old.workspaceEpoch === null ||
            old.workspaceEpoch >= (workspace.keyEpoch ?? 0) ||
            wrap.recipient !== "workspace" ||
            wrap.chatEpoch !== old.chatEpoch
          ) {
            invalidKeys();
          }
          const [chat] = await tx.select().from(chats).where(eq(chats.id, old.chatId));
          if (chat?.scope === "workspace") {
            await validateChatWraps(tx, chat, workspace, [], [wrap], [old.chatEpoch]);
            await insertChatWraps(tx, chat, workspace, [wrap], workspace.ownerId);
          }
          await tx.delete(e2eeChatKeyWraps).where(eq(e2eeChatKeyWraps.id, old.id));
        }
      });
    }),
};
