import { TRPCError } from "@trpc/server";
import { dashboardIdSchema } from "contracts/chatroom/dashboards";
import { and, eq, exists, isNull, or, type SQL, sql } from "drizzle-orm";
import { z } from "zod";

import { dashboardMembers, type DashboardRow, dashboards } from "platform/db/schema/dashboards";
import { workspaceMembers, workspaces } from "platform/db/schema/workspaces";
import { invalidate } from "platform/live/invalidations";
import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import { sessionProcedure } from "platform/trpc/procedures";
import { workspaceAudience } from "platform/workspaces/access";
import { type ChatWorkspace, requirePickedMembers } from "../chats/access";

export type AuthorizedDashboard = { dashboard: DashboardRow; workspace: ChatWorkspace };

/**
 * Condition on `dashboards`: rows `userId` may open. `personal` only its creator (never the
 * workspace owner), `shared` also picked members, `workspace` everyone in it. The caller also
 * establishes workspace access.
 */
export function visibleDashboards(db: Database, userId: string): SQL | undefined {
  const picked = db
    .select({ one: sql`1` })
    .from(dashboardMembers)
    .where(
      and(eq(dashboardMembers.dashboardId, dashboards.id), eq(dashboardMembers.userId, userId)),
    );
  return or(
    eq(dashboards.scope, "workspace"),
    eq(dashboards.userId, userId),
    and(eq(dashboards.scope, "shared"), exists(picked)),
  );
}

/**
 * Loads a dashboard `userId` may open, with its workspace; `null` alike when it does not exist,
 * its workspace is archived or foreign, or its audience excludes the user. Being off is not
 * decided here: a viewer may learn that a dashboard they could open is off.
 */
export async function authorizeDashboard(
  db: Database,
  dashboardId: string,
  userId: string,
): Promise<AuthorizedDashboard | null> {
  const member = db
    .select({ one: sql`1` })
    .from(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, dashboards.workspaceId),
        eq(workspaceMembers.userId, userId),
      ),
    );
  const [found] = await db
    .select({
      dashboard: dashboards,
      workspace: { id: workspaces.id, ownerId: workspaces.ownerId, keyEpoch: workspaces.keyEpoch },
    })
    .from(dashboards)
    .innerJoin(workspaces, eq(workspaces.id, dashboards.workspaceId))
    .where(
      and(
        eq(dashboards.id, dashboardId),
        isNull(workspaces.archivedAt),
        or(eq(workspaces.ownerId, userId), exists(member)),
        visibleDashboards(db, userId),
      ),
    )
    .limit(1);
  return found ?? null;
}

/**
 * Managers are the creator and, for `workspace` dashboards only, the workspace owner. Only
 * meaningful after {@link authorizeDashboard}.
 */
export function canManageDashboard(
  dashboard: Pick<DashboardRow, "userId" | "scope">,
  workspace: { ownerId: string },
  userId: string,
): boolean {
  return (
    dashboard.userId === userId || (dashboard.scope === "workspace" && workspace.ownerId === userId)
  );
}

/** A signed-in user who may open `dashboard`. Adds `ctx.dashboard` and `ctx.workspace`. */
export const dashboardProcedure = sessionProcedure
  .input(z.object({ dashboard: dashboardIdSchema }))
  .use(async ({ ctx, input, next }) => {
    const access = await authorizeDashboard(ctx.db, input.dashboard, ctx.identity.id);
    if (!access) throw new TRPCError({ code: "NOT_FOUND", message: "Dashboard not found." });
    return next({ ctx: access });
  });

/** {@link dashboardProcedure} for managers; other viewers get `FORBIDDEN` (they can see it). */
export const managedDashboardProcedure = dashboardProcedure.use(({ ctx, next }) => {
  if (!canManageDashboard(ctx.dashboard, ctx.workspace, ctx.identity.id)) {
    throw new TRPCError({ code: "FORBIDDEN", message: "Only its managers can do this." });
  }
  return next();
});

/** Locks the dashboard row and returns its current state, serializing changes to it. */
export async function lockDashboard(tx: Database, dashboardId: string): Promise<DashboardRow> {
  const [row] = await tx
    .select()
    .from(dashboards)
    .where(eq(dashboards.id, dashboardId))
    .for("no key update");
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Dashboard not found." });
  return row;
}

/** Picked members of a shared dashboard (never the creator), in insertion-independent order. */
export async function dashboardMemberIds(db: Database, dashboardId: string): Promise<string[]> {
  const rows = await db
    .select({ userId: dashboardMembers.userId })
    .from(dashboardMembers)
    .where(eq(dashboardMembers.dashboardId, dashboardId))
    .orderBy(dashboardMembers.userId);
  return rows.map((row) => row.userId);
}

/** Replaces a shared dashboard's picked members. */
export async function setDashboardMembers(
  tx: Database,
  dashboard: Pick<DashboardRow, "id" | "userId">,
  workspace: { id: string; ownerId: string },
  userIds: string[],
): Promise<void> {
  await requirePickedMembers(tx, dashboard.userId, workspace, userIds);
  await tx.delete(dashboardMembers).where(eq(dashboardMembers.dashboardId, dashboard.id));
  if (userIds.length > 0) {
    await tx.insert(dashboardMembers).values(
      userIds.map((userId) => ({
        dashboardId: dashboard.id,
        userId,
        workspaceId: workspace.id,
      })),
    );
  }
}

/** Everyone who can open the dashboard now, for invalidations. */
export async function dashboardAudience(
  db: Database,
  dashboard: Pick<DashboardRow, "id" | "userId" | "scope">,
  workspace: { id: string; ownerId: string },
): Promise<string[]> {
  if (dashboard.scope === "workspace") return workspaceAudience(db, workspace);
  if (dashboard.scope === "personal") return [dashboard.userId];
  return [dashboard.userId, ...(await dashboardMemberIds(db, dashboard.id))];
}

/**
 * Tells `audience` to refetch the dashboard and the lists it appears in. Call after commit, with
 * the audiences from before and after an access change combined.
 */
export async function announceDashboardChange(
  kv: Kv,
  audience: Iterable<string>,
  dashboard: { id: string; workspaceId: string },
): Promise<void> {
  await invalidate(kv, audience, [
    { path: ["dashboards"], input: { dashboard: dashboard.id } },
    { path: ["dashboards", "list"], input: { workspace: dashboard.workspaceId } },
    { path: ["dashboards", "managed"], input: { workspace: dashboard.workspaceId } },
    { path: ["dashboards", "alwaysAllowed"] },
  ]);
}
