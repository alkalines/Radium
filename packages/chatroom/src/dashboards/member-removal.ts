import { and, eq, inArray, or } from "drizzle-orm";

import {
  dashboardChatPermissions,
  dashboardMembers,
  dashboards,
  permissionPolicies,
} from "platform/db/schema/dashboards";
import type { Database } from "platform/ports/types";

/**
 * A removed workspace member loses every shared dashboard: their picked-member rows go, and the
 * dashboards they were in, or created as `shared`, need a new key before the next revision.
 * Workspace dashboards rekey through the workspace key rotation. Their answers and policy go too,
 * so nothing they once allowed revives if they are added again. Set-based and idempotent.
 */
export async function revokeMemberDashboards(
  tx: Database,
  workspaceId: string,
  userId: string,
): Promise<void> {
  const mine = and(
    eq(dashboardMembers.workspaceId, workspaceId),
    eq(dashboardMembers.userId, userId),
  );
  const picked = tx.select({ id: dashboardMembers.dashboardId }).from(dashboardMembers).where(mine);
  await tx
    .update(dashboards)
    .set({ rekey: true })
    .where(
      or(
        inArray(dashboards.id, picked),
        and(
          eq(dashboards.workspaceId, workspaceId),
          eq(dashboards.userId, userId),
          eq(dashboards.scope, "shared"),
        ),
      ),
    );
  await tx.delete(dashboardMembers).where(mine);
  const inWorkspace = tx
    .select({ id: dashboards.id })
    .from(dashboards)
    .where(eq(dashboards.workspaceId, workspaceId));
  await tx
    .delete(dashboardChatPermissions)
    .where(
      and(
        eq(dashboardChatPermissions.userId, userId),
        inArray(dashboardChatPermissions.dashboardId, inWorkspace),
      ),
    );
  await tx
    .delete(permissionPolicies)
    .where(
      and(eq(permissionPolicies.workspaceId, workspaceId), eq(permissionPolicies.userId, userId)),
    );
}
