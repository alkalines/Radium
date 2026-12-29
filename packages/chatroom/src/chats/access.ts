import { TRPCError } from "@trpc/server";
import { MAX_CHAT_MEMBERS } from "contracts/chatroom/chat";
import { and, eq, exists, inArray, isNull, or, type SQL, sql } from "drizzle-orm";
import { z } from "zod";

import { chatMembers, type ChatRow, chats } from "platform/db/schema/chats";
import { workspaceMembers, workspaces } from "platform/db/schema/workspaces";
import { invalidKeys } from "platform/e2ee/policy";
import type { Database } from "platform/ports/types";
import { sessionProcedure } from "platform/trpc/procedures";

/** The chat's workspace as chat procedures need it (request-scoped, never cached). */
export type ChatWorkspace = { id: string; ownerId: string; keyEpoch: number | null };

export type AuthorizedChat = { chat: ChatRow; workspace: ChatWorkspace };

/**
 * Loads a chat `userId` may read, with its workspace, in one statement; `null` when the chat does
 * not exist, its workspace is archived or foreign to the user, or the chat's scope hides it:
 * `personal` chats are visible to their creator only (never to the workspace owner), `shared` to
 * the creator and picked members, `workspace` to everyone in the workspace. A creator who left
 * the workspace loses access with it. `userId` must be server-derived.
 */
export async function authorizeChat(
  db: Database,
  chatId: string,
  userId: string,
): Promise<AuthorizedChat | null> {
  const member = db
    .select({ one: sql`1` })
    .from(workspaceMembers)
    .where(
      and(eq(workspaceMembers.workspaceId, chats.workspaceId), eq(workspaceMembers.userId, userId)),
    );
  const picked = db
    .select({ one: sql`1` })
    .from(chatMembers)
    .where(and(eq(chatMembers.chatId, chats.id), eq(chatMembers.userId, userId)));

  const [found] = await db
    .select({
      chat: chats,
      workspace: { id: workspaces.id, ownerId: workspaces.ownerId, keyEpoch: workspaces.keyEpoch },
    })
    .from(chats)
    .innerJoin(workspaces, eq(workspaces.id, chats.workspaceId))
    .where(
      and(
        eq(chats.id, chatId),
        isNull(workspaces.archivedAt),
        or(eq(workspaces.ownerId, userId), exists(member)),
        or(
          eq(chats.scope, "workspace"),
          eq(chats.userId, userId),
          and(eq(chats.scope, "shared"), exists(picked)),
        ),
      ),
    )
    .limit(1);
  return found ?? null;
}

/**
 * Condition on `chats`: rows of `workspaceId` that `userId` sees (`personal` only their own,
 * `shared` when picked, `workspace` always). Same rule as {@link authorizeChat}, for set-based
 * reads; the caller has already established workspace access. Owners of a workspace see exactly
 * this, so owner-only reads (telemetry, usage) pass the owner's id.
 */
export function visibleIn(workspaceId: string, userId: string): SQL | undefined {
  const picked = sql`(select 1 from ${chatMembers} where ${chatMembers.chatId} = ${chats.id} and ${chatMembers.userId} = ${userId})`;
  return and(
    eq(chats.workspaceId, workspaceId),
    or(
      eq(chats.userId, userId),
      eq(chats.scope, "workspace"),
      and(eq(chats.scope, "shared"), exists(picked)),
    ),
  );
}

/**
 * Management (rename-free settings, Project filing, deletion of others' workspace chats) belongs
 * to the creator, and for `workspace` chats also to the workspace owner. Only meaningful after
 * {@link authorizeChat}: ownership never grants access to someone's personal chat.
 */
export function canManageChat(chat: ChatRow, workspace: ChatWorkspace, userId: string): boolean {
  return chat.userId === userId || (chat.scope === "workspace" && workspace.ownerId === userId);
}

/** Chat ids: Convex `_id`s (imported) or UUIDv7 strings. */
export const chatInput = z.object({ chatId: z.string().min(1).max(64) });

/**
 * A signed-in user who can read the chat `chatId`. Adds `ctx.chat` and `ctx.workspace` (the
 * chat's). Missing and invisible chats both answer `NOT_FOUND`.
 */
export const chatProcedure = sessionProcedure.input(chatInput).use(async ({ ctx, input, next }) => {
  const access = await authorizeChat(ctx.db, input.chatId, ctx.identity.id);
  if (!access) throw new TRPCError({ code: "NOT_FOUND", message: "Chat not found." });
  return next({ ctx: access });
});

/** {@link chatProcedure} for managers only (see {@link canManageChat}); others get `NOT_FOUND`. */
export const managedChatProcedure = chatProcedure.use(({ ctx, next }) => {
  if (!canManageChat(ctx.chat, ctx.workspace, ctx.identity.id)) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Chat not found." });
  }
  return next();
});

/**
 * {@link chatProcedure} for renaming, pinning and deleting: managers, and for ACP chats everyone
 * who can read them (docs/deprecated/ACP.md "Who can use it"). Adds `ctx.acpSession` (the chat's ACP
 * session, or `null`).
 */
export const chatActorProcedure = chatProcedure.use(async ({ ctx, next }) => {
  // The ACP session lookup rides the host-wired AcpChatPort; without one (an embedder with no
  // ACP domain) every chat reads as Radium's own and only managers may act.
  const acpSession = ctx.acpChat ? await ctx.acpChat.sessionForChat(ctx.db, ctx.chat.id) : null;
  if (!acpSession && !canManageChat(ctx.chat, ctx.workspace, ctx.identity.id)) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Chat not found." });
  }
  return next({ ctx: { acpSession } });
});

/** Picked members of a shared chat (never the creator), in insertion-independent order. */
export async function chatMemberIds(db: Database, chatId: string): Promise<string[]> {
  const rows = await db
    .select({ userId: chatMembers.userId })
    .from(chatMembers)
    .where(eq(chatMembers.chatId, chatId))
    .orderBy(chatMembers.userId);
  return rows.map((row) => row.userId);
}

/**
 * Checks the picked members of a shared chat or dashboard: each a current workspace user other
 * than the creator, no duplicates, at most {@link MAX_CHAT_MEMBERS}.
 */
export async function requirePickedMembers(
  db: Database,
  creatorId: string,
  workspace: { id: string; ownerId: string },
  userIds: string[],
): Promise<void> {
  if (
    userIds.length > MAX_CHAT_MEMBERS ||
    new Set(userIds).size !== userIds.length ||
    userIds.includes(creatorId)
  ) {
    invalidKeys();
  }
  const others = userIds.filter((id) => id !== workspace.ownerId);
  if (others.length === 0) return;
  const rows = await db
    .select({ userId: workspaceMembers.userId })
    .from(workspaceMembers)
    .where(
      and(eq(workspaceMembers.workspaceId, workspace.id), inArray(workspaceMembers.userId, others)),
    );
  if (rows.length !== others.length) invalidKeys();
}

/** Replaces a shared chat's picked members (see {@link requirePickedMembers}). */
export async function setChatMembers(
  tx: Database,
  chat: Pick<ChatRow, "id" | "userId">,
  workspace: { id: string; ownerId: string },
  userIds: string[],
): Promise<void> {
  await requirePickedMembers(tx, chat.userId, workspace, userIds);
  await tx.delete(chatMembers).where(eq(chatMembers.chatId, chat.id));
  if (userIds.length > 0) {
    await tx
      .insert(chatMembers)
      .values(userIds.map((userId) => ({ chatId: chat.id, userId, workspaceId: workspace.id })));
  }
}
