import { and, eq, exists, or, type SQL, sql } from "drizzle-orm";

import { chatMembers, chats } from "../db/schema/chats";
import { chatFiles, type FileRow } from "../db/schema/files";
import type { Database } from "../ports/types";
import { loadWorkspaceAccess } from "../workspaces/access";

/**
 * SQL condition on `chats` rows `userId` may read, by scope alone: `workspace` chats, their own,
 * and `shared` chats they are picked for. Workspace membership is not part of it; callers check it
 * separately (it is the same for every chat of one workspace). Same rule as `authorizeChat`
 * (`src/chats/access.ts`), expressed for set-based statements: personal chats stay private even
 * from the workspace owner.
 */
export function readableChats(db: Database, userId: string): SQL {
  const picked = db
    .select({ one: sql`1` })
    .from(chatMembers)
    .where(and(eq(chatMembers.chatId, chats.id), eq(chatMembers.userId, userId)));
  return or(
    eq(chats.scope, "workspace"),
    eq(chats.userId, userId),
    and(eq(chats.scope, "shared"), exists(picked)),
  ) as SQL;
}

/**
 * Whether `userId` may download `file`. The one place file visibility is decided: the download
 * route calls it and nothing else compares uploaders or workspaces.
 *
 * The caller must still have access to the file's workspace (owner or member, so removing a member
 * revokes their old uploads), checked first. Then the uploader may read their own file, and so
 * may anyone who can read a chat that references it (shared chats: creator and picked members;
 * personal chats: the creator only; `workspace` chats: everyone in the workspace). Workspace
 * ownership alone never opens a file, because personal chats are private even from owners.
 */
export async function canReadFile(
  db: Database,
  file: Pick<FileRow, "id" | "workspaceId" | "uploaderId">,
  userId: string,
): Promise<boolean> {
  const access = await loadWorkspaceAccess(db, { workspace: file.workspaceId, userId });
  if (access === null) return false;
  if (file.uploaderId === userId) return true;

  const [reference] = await db
    .select({ one: sql`1` })
    .from(chatFiles)
    .innerJoin(chats, eq(chats.id, chatFiles.chatId))
    .where(and(eq(chatFiles.fileId, file.id), readableChats(db, userId)))
    .limit(1);
  return reference !== undefined;
}
