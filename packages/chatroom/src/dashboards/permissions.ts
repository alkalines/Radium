import { TRPCError } from "@trpc/server";
import {
  DASHBOARD_ANSWERS,
  dashboardAllowedChatSchema,
  type DashboardAnswer,
  MAX_ALWAYS_ALLOWED_DASHBOARDS,
  permissionPolicySchema,
} from "contracts/chatroom/dashboards";
import { userIdSchema } from "contracts/e2ee/keys";
import { and, asc, count, eq, isNull, ne } from "drizzle-orm";
import { z } from "zod";

import { user } from "platform/db/schema/auth";
import { chats } from "platform/db/schema/chats";
import {
  dashboardChatPermissions,
  type DashboardRow,
  dashboards,
  permissionPolicies,
} from "platform/db/schema/dashboards";
import { invalidate } from "platform/live/invalidations";
import type { Database } from "platform/ports/types";
import { router } from "platform/trpc/init";
import { workspaceProcedure } from "platform/workspaces/procedures";
import { authorizeChat, type ChatWorkspace, visibleIn } from "../chats/access";
import { lockChat } from "../chats/keys";
import {
  announceDashboardChange,
  authorizeDashboard,
  canManageDashboard,
  dashboardAudience,
  lockDashboard,
  managedDashboardProcedure,
} from "./access";

/*
 * Which chats' models may touch a saved dashboard. A permission belongs to a person and a chat, so
 * in a shared chat one manager's "always" never covers another person's message. The stored row is
 * the only authority: approval messages in the chat history are never trusted.
 */

/** One reply of one person's turn in one chat. */
export type TurnScope = { chatId: string; userId: string; replyId: string };

export type DashboardPermission =
  /** Missing, or this person does not manage it: both look like it does not exist. */
  | { state: "missing" }
  /** Refused without asking: turned off, locked, or denied for this reply. */
  | { state: "off" | "locked" | "denied" }
  | { state: "ask" }
  | { state: "allowed"; dashboard: DashboardRow; workspace: ChatWorkspace };

/**
 * Whether the model may use `dashboardId` now. Reads everything afresh, so removing a chat,
 * locking or turning off takes effect on the model's next call during a running reply.
 */
export async function dashboardPermission(
  db: Database,
  dashboardId: string,
  turn: TurnScope,
): Promise<DashboardPermission> {
  const access = await authorizeDashboard(db, dashboardId, turn.userId);
  if (!access || !canManageDashboard(access.dashboard, access.workspace, turn.userId)) {
    return { state: "missing" };
  }
  // A dashboard of another workspace than the chat's is as good as missing.
  const chat = await authorizeChat(db, turn.chatId, turn.userId);
  if (chat?.workspace.id !== access.workspace.id) return { state: "missing" };
  if (!access.dashboard.enabled) return { state: "off" };
  if (access.dashboard.agentsLocked) return { state: "locked" };
  const [answer] = await db
    .select()
    .from(dashboardChatPermissions)
    .where(
      and(
        eq(dashboardChatPermissions.dashboardId, dashboardId),
        eq(dashboardChatPermissions.chatId, turn.chatId),
        eq(dashboardChatPermissions.userId, turn.userId),
      ),
    );
  if (!answer || (answer.replyId !== null && answer.replyId !== turn.replyId)) {
    return { state: "ask" };
  }
  return answer.allowed ? { state: "allowed", ...access } : { state: "denied" };
}

/** Dashboards `userId` always allowed in a chat and may still use there, in a stable order. */
export async function alwaysAllowedDashboards(
  db: Database,
  chat: { id: string; workspace: ChatWorkspace },
  userId: string,
): Promise<DashboardRow[]> {
  const rows = await db
    .select({ dashboard: dashboards })
    .from(dashboardChatPermissions)
    .innerJoin(dashboards, eq(dashboards.id, dashboardChatPermissions.dashboardId))
    .where(
      and(
        eq(dashboardChatPermissions.chatId, chat.id),
        eq(dashboardChatPermissions.userId, userId),
        eq(dashboardChatPermissions.allowed, true),
        isNull(dashboardChatPermissions.replyId),
        eq(dashboards.workspaceId, chat.workspace.id),
        eq(dashboards.enabled, true),
        eq(dashboards.agentsLocked, false),
      ),
    )
    .orderBy(asc(dashboardChatPermissions.createdAt), asc(dashboards.id));
  return rows
    .map((row) => row.dashboard)
    .filter((dashboard) => canManageDashboard(dashboard, chat.workspace, userId));
}

/** Replaces the person's answer for one chat. The dashboard and chat rows are locked first. */
async function storeAnswer(
  tx: Database,
  dashboardId: string,
  turn: TurnScope,
  answer: DashboardAnswer,
): Promise<void> {
  if (answer === "always") {
    // The chat lock serializes concurrent answers, so two prompts cannot both take the last place.
    await lockChat(tx, turn.chatId);
    const [always] = await tx
      .select({ total: count() })
      .from(dashboardChatPermissions)
      .where(
        and(
          eq(dashboardChatPermissions.chatId, turn.chatId),
          eq(dashboardChatPermissions.userId, turn.userId),
          eq(dashboardChatPermissions.allowed, true),
          isNull(dashboardChatPermissions.replyId),
          ne(dashboardChatPermissions.dashboardId, dashboardId),
        ),
      );
    if ((always?.total ?? 0) >= MAX_ALWAYS_ALLOWED_DASHBOARDS) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `A chat can always use at most ${MAX_ALWAYS_ALLOWED_DASHBOARDS} dashboards. Allow it once instead.`,
      });
    }
  }
  const values = {
    allowed: answer !== "deny",
    replyId: answer === "always" ? null : turn.replyId,
    createdAt: new Date(),
  };
  await tx
    .insert(dashboardChatPermissions)
    .values({ dashboardId, chatId: turn.chatId, userId: turn.userId, ...values })
    .onConflictDoUpdate({
      target: [
        dashboardChatPermissions.dashboardId,
        dashboardChatPermissions.chatId,
        dashboardChatPermissions.userId,
      ],
      set: values,
    });
}

export const dashboardPermissionProcedures = {
  /**
   * Stores the caller's answer to a permission prompt. The browser calls it before it lets the
   * waiting call continue, so the call finds the row.
   */
  answerChat: managedDashboardProcedure
    .input(
      z.object({
        chatId: z.string().min(1).max(64),
        replyId: z.string().min(1).max(128),
        answer: z.enum(DASHBOARD_ANSWERS),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.identity.id;
      const chat = await authorizeChat(ctx.db, input.chatId, userId);
      if (chat?.workspace.id !== ctx.workspace.id) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Chat not found." });
      }
      await ctx.db.transaction(async (tx) => {
        const dashboard = await lockDashboard(tx, ctx.dashboard.id);
        if (input.answer !== "deny" && (!dashboard.enabled || dashboard.agentsLocked)) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: dashboard.enabled
              ? "This dashboard is locked against agents."
              : "This dashboard is turned off.",
          });
        }
        await storeAnswer(
          tx,
          dashboard.id,
          { chatId: input.chatId, userId, replyId: input.replyId },
          input.answer,
        );
      });
      await announceDashboardChange(
        ctx.kv,
        await dashboardAudience(ctx.db, ctx.dashboard, ctx.workspace),
        ctx.dashboard,
      );
    }),

  /** Chats always allowed on this dashboard, by every manager, oldest first. */
  allowedChats: managedDashboardProcedure
    .output(z.array(dashboardAllowedChatSchema))
    .query(async ({ ctx }) => {
      const rows = await ctx.db
        .select({
          chatId: dashboardChatPermissions.chatId,
          createdAt: dashboardChatPermissions.createdAt,
          user: { id: user.id, name: user.name },
          readable: chats.id,
        })
        .from(dashboardChatPermissions)
        .innerJoin(user, eq(user.id, dashboardChatPermissions.userId))
        .leftJoin(
          chats,
          and(
            eq(chats.id, dashboardChatPermissions.chatId),
            visibleIn(ctx.workspace.id, ctx.identity.id),
          ),
        )
        .where(
          and(
            eq(dashboardChatPermissions.dashboardId, ctx.dashboard.id),
            eq(dashboardChatPermissions.allowed, true),
            isNull(dashboardChatPermissions.replyId),
          ),
        )
        .orderBy(asc(dashboardChatPermissions.createdAt), asc(dashboardChatPermissions.chatId));
      return rows.map((row) => ({
        chat: { id: row.chatId, canOpen: row.readable !== null },
        user: row.user,
        createdAt: row.createdAt.getTime(),
      }));
    }),

  /** Removes one person's permission for one chat; the model's next call there asks again. */
  removeChat: managedDashboardProcedure
    .input(z.object({ chatId: z.string().min(1).max(64), userId: userIdSchema }))
    .mutation(async ({ ctx, input }) => {
      await ctx.db
        .delete(dashboardChatPermissions)
        .where(
          and(
            eq(dashboardChatPermissions.dashboardId, ctx.dashboard.id),
            eq(dashboardChatPermissions.chatId, input.chatId),
            eq(dashboardChatPermissions.userId, input.userId),
          ),
        );
      await announceDashboardChange(
        ctx.kv,
        await dashboardAudience(ctx.db, ctx.dashboard, ctx.workspace),
        ctx.dashboard,
      );
    }),

  /** Locks the dashboard against every model, forgetting all answers, or lets chats ask again. */
  setLocked: managedDashboardProcedure
    .input(z.object({ locked: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      await ctx.db.transaction(async (tx) => {
        const dashboard = await lockDashboard(tx, ctx.dashboard.id);
        await tx
          .update(dashboards)
          .set({ agentsLocked: input.locked })
          .where(eq(dashboards.id, dashboard.id));
        if (input.locked) {
          await tx
            .delete(dashboardChatPermissions)
            .where(eq(dashboardChatPermissions.dashboardId, dashboard.id));
        }
      });
      await announceDashboardChange(
        ctx.kv,
        await dashboardAudience(ctx.db, ctx.dashboard, ctx.workspace),
        ctx.dashboard,
      );
    }),
};

const DEFAULT_POLICY = { createDashboards: "ask", editDashboards: "ask" } as const;

/**
 * The caller's own permission policy in one workspace. It is only a stored preference: the
 * person's unlocked browser reads it and answers prompts for them, so every server check still
 * applies to an automatic answer.
 */
export const permissionsRouter = router({
  policy: workspaceProcedure.output(permissionPolicySchema).query(async ({ ctx }) => {
    const [row] = await ctx.db
      .select({
        createDashboards: permissionPolicies.createDashboards,
        editDashboards: permissionPolicies.editDashboards,
      })
      .from(permissionPolicies)
      .where(
        and(
          eq(permissionPolicies.workspaceId, ctx.workspace.id),
          eq(permissionPolicies.userId, ctx.identity.id),
        ),
      );
    return row ?? DEFAULT_POLICY;
  }),

  setPolicy: workspaceProcedure
    .input(permissionPolicySchema.partial())
    .mutation(async ({ ctx, input }) => {
      const { workspace, ...choices } = input;
      if (Object.keys(choices).length === 0) return;
      await ctx.db
        .insert(permissionPolicies)
        .values({ workspaceId: workspace, userId: ctx.identity.id, ...choices })
        .onConflictDoUpdate({
          target: [permissionPolicies.workspaceId, permissionPolicies.userId],
          set: choices,
        });
      await invalidate(
        ctx.kv,
        [ctx.identity.id],
        [{ path: ["permissions", "policy"], input: { workspace } }],
      );
    }),
});
