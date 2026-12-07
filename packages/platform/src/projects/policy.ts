import type { WorkspaceRole } from "contracts/workspaces/workspace";

/**
 * Project management (rename, appearance, delete) belongs to its creator and the workspace owner.
 * Any workspace member reads and creates Projects. A Project whose creator account was deleted
 * (`user_id` null) is managed by the owner alone. Callers have already authorized workspace
 * access, so a removed member loses management of their Projects with their access.
 */
export function canManageProject(
  project: { userId: string | null },
  workspace: { role: WorkspaceRole },
  userId: string,
): boolean {
  return workspace.role === "owner" || project.userId === userId;
}
