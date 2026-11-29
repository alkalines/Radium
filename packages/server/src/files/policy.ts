import type { FileRow } from "../db/schema/files";
import type { Database } from "../ports/types";
import { loadWorkspaceAccess } from "../workspaces/access";

/**
 * Whether `userId` may download `file`. The one place file visibility is decided: the download
 * route calls it and nothing else compares uploaders or workspaces.
 *
 * T2 rule, deliberately conservative: the caller must still have access to the file's workspace
 * (owner or member, so removing a member revokes their old uploads) **and** must be the uploader.
 * Workspace ownership alone never opens a file, because attachments belong to chats and personal
 * chats are private even from workspace owners.
 *
 * T6.6 extends this function: a file referenced by a chat becomes readable by whoever can read
 * that chat (shared chats: members; personal chats: the creator only), while unreferenced
 * uploads stay uploader-only. Keep the workspace-access check first when doing so.
 */
export async function canReadFile(
  db: Database,
  file: Pick<FileRow, "workspaceId" | "uploaderId">,
  userId: string,
): Promise<boolean> {
  if (file.uploaderId !== userId) return false;

  const access = await loadWorkspaceAccess(db, { workspace: file.workspaceId, userId });
  return access !== null;
}
