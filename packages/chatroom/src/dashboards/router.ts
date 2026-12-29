import { TRPCError } from "@trpc/server";
import {
  dashboardCreateSchema,
  dashboardDetailSchema,
  dashboardHistoryEntrySchema,
  dashboardReviseSchema,
  dashboardViewSchema,
  managedDashboardSchema,
  servedDashboardSchema,
} from "contracts/chatroom/dashboards";
import { positiveIntSchema } from "contracts/e2ee/keys";
import { and, count, desc, eq, inArray, isNull, lt } from "drizzle-orm";
import { toBase64Url } from "radium-crypto";
import { z } from "zod";

import { user } from "platform/db/schema/auth";
import { chats } from "platform/db/schema/chats";
import {
  dashboardChatPermissions,
  dashboardRevisions,
  type DashboardRow,
  dashboards,
} from "platform/db/schema/dashboards";
import { invalidKeys, lockWorkspace } from "platform/e2ee/policy";
import type { Database } from "platform/ports/types";
import { router } from "platform/trpc/init";
import { workspaceProcedure } from "platform/workspaces/procedures";
import { authorizeChat, chatProcedure, visibleIn } from "../chats/access";
import {
  announceDashboardChange,
  canManageDashboard,
  dashboardAudience,
  dashboardProcedure,
  lockDashboard,
  managedDashboardProcedure,
  setDashboardMembers,
  visibleDashboards,
} from "./access";
import { currentDashboardKey, dashboardKeyProcedures, insertDashboardKeys } from "./keys";
import { alwaysAllowedDashboards, dashboardPermissionProcedures } from "./permissions";
import { appendRevision, insertFirstRevision, servedRevision } from "./revisions";
import { dashboardRunProcedures } from "./run";

const HISTORY_PAGE = 50;

/** `rows` as `userId` sees them, in order, with creator names and latest sealed titles. */
async function dashboardViews(
  db: Database,
  workspace: { ownerId: string },
  userId: string,
  rows: DashboardRow[],
): Promise<z.infer<typeof dashboardViewSchema>[]> {
  if (rows.length === 0) return [];
  const details = await db
    .select({
      id: dashboards.id,
      creator: user.name,
      title: dashboardRevisions.sealedTitle,
      epoch: dashboardRevisions.keyEpoch,
    })
    .from(dashboards)
    .innerJoin(user, eq(user.id, dashboards.userId))
    .innerJoin(
      dashboardRevisions,
      and(
        eq(dashboardRevisions.dashboardId, dashboards.id),
        eq(dashboardRevisions.revision, dashboards.latestRevision),
      ),
    )
    .where(
      inArray(
        dashboards.id,
        rows.map((row) => row.id),
      ),
    );
  const byId = new Map(details.map((row) => [row.id, row]));
  return rows.flatMap((row) => {
    const detail = byId.get(row.id);
    // Deleted between the two reads.
    if (!detail) return [];
    const canManage = canManageDashboard(row, workspace, userId);
    return [
      {
        id: row.id,
        workspace: row.workspaceId,
        e2eeId: row.e2eeId,
        scope: row.scope,
        creator: { id: row.userId, name: detail.creator },
        enabled: row.enabled,
        agentsLocked: row.agentsLocked,
        canManage,
        isCreator: row.userId === userId,
        draft: row.userId === userId ? row.draftId : null,
        revision: row.latestRevision,
        title:
          row.enabled || canManage ? { epoch: detail.epoch, box: toBase64Url(detail.title) } : null,
        createdAt: row.createdAt.getTime(),
        updatedAt: row.updatedAt.getTime(),
      },
    ];
  });
}

/** Dashboards of a workspace the user can open, most recently updated first. */
async function openableDashboards(db: Database, workspaceId: string, userId: string) {
  return db
    .select()
    .from(dashboards)
    .where(and(eq(dashboards.workspaceId, workspaceId), visibleDashboards(db, userId)))
    .orderBy(desc(dashboards.updatedAt), desc(dashboards.id));
}

export const dashboardsRouter = router({
  ...dashboardKeyProcedures,
  ...dashboardPermissionProcedures,
  ...dashboardRunProcedures,

  /**
   * Saves a draft as the caller's dashboard; the only way one comes into being. Saving the same
   * draft again answers with the existing dashboard. The server cannot see whether the draft
   * exists (replies are sealed), so it only requires that the caller can open the chat.
   */
  create: workspaceProcedure
    .input(dashboardCreateSchema)
    .output(z.object({ id: z.string(), created: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.identity.id;
      const chat = await authorizeChat(ctx.db, input.chatId, userId);
      if (chat?.workspace.id !== ctx.workspace.id) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Chat not found." });
      }
      if (input.scope !== "shared" && input.members !== undefined) invalidKeys();
      const saved = await ctx.db.transaction(async (tx) => {
        const workspace = await lockWorkspace(tx, ctx.workspace.id);
        const [dashboard] = await tx
          .insert(dashboards)
          .values({
            id: input.id,
            workspaceId: workspace.id,
            userId,
            scope: input.scope,
            draftId: input.draftId,
            e2eeId: input.keys.e2eeId,
            keyEpoch: 1,
            latestRevision: 1,
          })
          .onConflictDoNothing()
          .returning();
        if (!dashboard) {
          const [existing] = await tx
            .select({ id: dashboards.id })
            .from(dashboards)
            .where(and(eq(dashboards.draftId, input.draftId), eq(dashboards.userId, userId)));
          // Otherwise the id is taken by a dashboard the caller need not know about.
          if (!existing) invalidKeys();
          return { id: existing.id, dashboard: null };
        }
        await setDashboardMembers(tx, dashboard, workspace, input.members ?? []);
        await insertDashboardKeys(tx, dashboard, workspace, input.keys);
        await insertFirstRevision(tx, dashboard, input.content, input.chatId);
        return { id: dashboard.id, dashboard };
      });
      if (saved.dashboard) {
        await announceDashboardChange(
          ctx.kv,
          await dashboardAudience(ctx.db, saved.dashboard, ctx.workspace),
          saved.dashboard,
        );
      }
      return { id: saved.id, created: saved.dashboard !== null };
    }),

  /** Dashboards the caller can open; ones that are off only for their managers. */
  list: workspaceProcedure.output(z.array(dashboardViewSchema)).query(async ({ ctx }) => {
    const rows = await openableDashboards(ctx.db, ctx.workspace.id, ctx.identity.id);
    const listed = rows.filter(
      (row) => row.enabled || canManageDashboard(row, ctx.workspace, ctx.identity.id),
    );
    return dashboardViews(ctx.db, ctx.workspace, ctx.identity.id, listed);
  }),

  /** Dashboards the caller manages, for Workspace settings. Nothing hints at any others. */
  managed: workspaceProcedure.output(z.array(managedDashboardSchema)).query(async ({ ctx }) => {
    const rows = (await openableDashboards(ctx.db, ctx.workspace.id, ctx.identity.id)).filter(
      (row) => canManageDashboard(row, ctx.workspace, ctx.identity.id),
    );
    const views = await dashboardViews(ctx.db, ctx.workspace, ctx.identity.id, rows);
    if (views.length === 0) return [];
    const totals = await ctx.db
      .select({ id: dashboardChatPermissions.dashboardId, total: count() })
      .from(dashboardChatPermissions)
      .where(
        and(
          inArray(
            dashboardChatPermissions.dashboardId,
            views.map((view) => view.id),
          ),
          eq(dashboardChatPermissions.allowed, true),
          isNull(dashboardChatPermissions.replyId),
        ),
      )
      .groupBy(dashboardChatPermissions.dashboardId);
    const byId = new Map(totals.map((row) => [row.id, row.total]));
    return views.map((view) => ({ ...view, allowedChats: byId.get(view.id) ?? 0 }));
  }),

  /** One dashboard with its latest revision; without content for a viewer while it is off. */
  get: dashboardProcedure.output(dashboardDetailSchema).query(async ({ ctx }) => {
    const [view] = await dashboardViews(ctx.db, ctx.workspace, ctx.identity.id, [ctx.dashboard]);
    if (!view) throw new TRPCError({ code: "NOT_FOUND", message: "Dashboard not found." });
    if (!view.title) return { ...view, content: null };
    const [latest] = await ctx.db
      .select()
      .from(dashboardRevisions)
      .where(
        and(
          eq(dashboardRevisions.dashboardId, view.id),
          eq(dashboardRevisions.revision, view.revision),
        ),
      );
    return { ...view, content: latest ? servedRevision(latest) : null };
  }),

  /** Dashboards the caller always allowed in a chat; their browser sends them with each turn. */
  alwaysAllowed: chatProcedure.output(z.array(z.string())).query(async ({ ctx }) => {
    const rows = await alwaysAllowedDashboards(
      ctx.db,
      { id: ctx.chat.id, workspace: ctx.workspace },
      ctx.identity.id,
    );
    return rows.map((row) => row.id);
  }),

  /** What happened to the dashboard, newest first; managers only. */
  history: managedDashboardProcedure
    .input(z.object({ before: positiveIntSchema.optional() }))
    .output(z.object({ entries: z.array(dashboardHistoryEntrySchema), more: z.boolean() }))
    .query(async ({ ctx, input }) => {
      const rows = await ctx.db
        .select({
          revision: dashboardRevisions.revision,
          action: dashboardRevisions.action,
          createdAt: dashboardRevisions.createdAt,
          chatId: dashboardRevisions.chatId,
          readable: chats.id,
          userId: user.id,
          userName: user.name,
        })
        .from(dashboardRevisions)
        .leftJoin(user, eq(user.id, dashboardRevisions.userId))
        // The chat access rule decides; a deleted chat and a hidden one both leave no match.
        .leftJoin(
          chats,
          and(
            eq(chats.id, dashboardRevisions.chatId),
            visibleIn(ctx.workspace.id, ctx.identity.id),
          ),
        )
        .where(
          and(
            eq(dashboardRevisions.dashboardId, ctx.dashboard.id),
            input.before === undefined ? undefined : lt(dashboardRevisions.revision, input.before),
          ),
        )
        .orderBy(desc(dashboardRevisions.revision))
        .limit(HISTORY_PAGE + 1);
      return {
        entries: rows.slice(0, HISTORY_PAGE).map((row) => ({
          revision: row.revision,
          action: row.action,
          user:
            row.userId === null || row.userName === null
              ? null
              : { id: row.userId, name: row.userName },
          chat: row.chatId === null ? null : { id: row.chatId, canOpen: row.readable !== null },
          createdAt: row.createdAt.getTime(),
        })),
        more: rows.length > HISTORY_PAGE,
      };
    }),

  /** An earlier revision's sealed content, to restore it; managers only. */
  revision: managedDashboardProcedure
    .input(z.object({ revision: positiveIntSchema }))
    .output(servedDashboardSchema)
    .query(async ({ ctx, input }) => {
      const [row] = await ctx.db
        .select()
        .from(dashboardRevisions)
        .where(
          and(
            eq(dashboardRevisions.dashboardId, ctx.dashboard.id),
            eq(dashboardRevisions.revision, input.revision),
          ),
        );
      if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Revision not found." });
      return servedRevision(row);
    }),

  /** Saves a rename or a restored revision as the newest one. */
  revise: managedDashboardProcedure
    .input(dashboardReviseSchema)
    .output(z.object({ revision: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const revision = await ctx.db.transaction(async (tx) => {
        const workspace = await lockWorkspace(tx, ctx.workspace.id);
        const dashboard = await lockDashboard(tx, ctx.dashboard.id);
        if (!(await currentDashboardKey(tx, dashboard, workspace))) invalidKeys();
        return appendRevision(tx, dashboard, { ...input, userId: ctx.identity.id, chatId: null });
      });
      await announceDashboardChange(
        ctx.kv,
        await dashboardAudience(ctx.db, ctx.dashboard, ctx.workspace),
        ctx.dashboard,
      );
      return { revision };
    }),

  /** Turns the dashboard off for everyone and every model, or on again with everything kept. */
  setEnabled: managedDashboardProcedure
    .input(z.object({ enabled: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      await ctx.db
        .update(dashboards)
        .set({ enabled: input.enabled })
        .where(eq(dashboards.id, ctx.dashboard.id));
      await announceDashboardChange(
        ctx.kv,
        await dashboardAudience(ctx.db, ctx.dashboard, ctx.workspace),
        ctx.dashboard,
      );
    }),

  /** Deletes the dashboard with its keys, revisions and permissions. Idempotent for managers. */
  delete: managedDashboardProcedure.mutation(async ({ ctx }) => {
    const audience = await dashboardAudience(ctx.db, ctx.dashboard, ctx.workspace);
    await ctx.db.delete(dashboards).where(eq(dashboards.id, ctx.dashboard.id));
    await announceDashboardChange(ctx.kv, audience, ctx.dashboard);
  }),
});
