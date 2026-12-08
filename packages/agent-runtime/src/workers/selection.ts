import { TRPCError } from "@trpc/server";
import {
  type ChatWorkerGrant,
  type ChatWorkerSelection,
  type ChatWorkerSelectionInput,
  grantedChatWorkerTools,
  validChatWorkerDirectory,
} from "contracts/worker/chat-tools";
import { and, eq } from "drizzle-orm";

import type { ChatRow } from "platform/db/schema/chats";
import { projectFolders, workers } from "platform/db/schema/workers";
import type { Database } from "platform/ports/types";

/*
 * A chat's Worker selection (`chats.worker_*` columns). Worker configuration is owner-only: only
 * the workspace owner picks a chat's Worker and tools and signs its standing grant. The directory
 * is always derived here, never taken from a client.
 */

/** The selection columns of a chat row, as written together. */
export type StoredWorkerSelection = Pick<
  ChatRow,
  "workerId" | "workerDirectory" | "workerTools" | "workerExecutionTarget" | "workerGrant"
>;

/** No selection. */
export const NO_WORKER_SELECTION: StoredWorkerSelection = {
  workerId: null,
  workerDirectory: null,
  workerTools: null,
  workerExecutionTarget: null,
  workerGrant: null,
};

/** A chat's stored selection as served, or `null` when it has none. */
export function chatWorkerSelection(chat: StoredWorkerSelection): ChatWorkerSelection | null {
  if (chat.workerTools === null) return null;
  return {
    tools: chat.workerTools,
    ...(chat.workerId !== null ? { workerId: chat.workerId } : {}),
    ...(chat.workerDirectory !== null ? { directory: chat.workerDirectory } : {}),
    ...(chat.workerExecutionTarget !== null ? { executionTarget: chat.workerExecutionTarget } : {}),
    ...(chat.workerGrant !== null ? { grant: chat.workerGrant } : {}),
  };
}

export function requireWorkerConfigurationAuthority(
  workspace: { ownerId: string },
  userId: string,
): void {
  if (workspace.ownerId !== userId) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Only the workspace owner can configure a Worker for chats.",
    });
  }
}

/** Requires `workerId` to be an active Worker of the workspace. */
export async function requireActiveWorker(
  db: Database,
  workspaceId: string,
  workerId: string,
): Promise<{ id: string; tempDirectory: string | null }> {
  const [worker] = await db
    .select({ id: workers.id, tempDirectory: workers.tempDirectory })
    .from(workers)
    .where(
      and(
        eq(workers.id, workerId),
        eq(workers.workspaceId, workspaceId),
        eq(workers.status, "active"),
      ),
    );
  if (!worker) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Worker must be active in this workspace.",
    });
  }
  return worker;
}

/**
 * A chat's Worker directory: the chat Project's folder on that Worker, else the Worker's reported
 * temp directory, else none (Worker tools then report that the Worker has no working directory).
 */
export async function deriveChatWorkerDirectory(
  db: Database,
  worker: { id: string; tempDirectory: string | null },
  projectId: string | null,
): Promise<string | null> {
  if (projectId !== null) {
    const [folder] = await db
      .select({ directory: projectFolders.directory })
      .from(projectFolders)
      .where(and(eq(projectFolders.projectId, projectId), eq(projectFolders.workerId, worker.id)));
    if (folder) return folder.directory;
  }
  const temp = worker.tempDirectory;
  return temp !== null && validChatWorkerDirectory(temp) ? temp : null;
}

/**
 * Validates an owner's requested selection and returns the columns to store. When the Worker is
 * unchanged and a directory is already stored (only tools were toggled), that directory is kept,
 * and the grant survives while it still covers exactly the granted tools; otherwise the directory
 * is derived again for the chat's Project and the owner's browser re-signs. The execution target
 * is part of the signed selection: any change (including to or from sandbox) drops the grant.
 * Only `sandbox` is stored non-null; absent/`host` both mean host execution.
 */
export async function resolveChatWorkerSelection(
  db: Database,
  input: {
    requested: ChatWorkerSelectionInput;
    userId: string;
    workspace: { id: string; ownerId: string };
    projectId: string | null;
    current: StoredWorkerSelection;
  },
): Promise<StoredWorkerSelection> {
  requireWorkerConfigurationAuthority(input.workspace, input.userId);
  const { workerId, tools } = input.requested;
  const executionTarget = input.requested.executionTarget === "sandbox" ? "sandbox" : null;
  if (executionTarget === "sandbox" && workerId === undefined) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Sandbox execution requires a Worker.",
    });
  }
  if (workerId === undefined) {
    return {
      workerId: null,
      workerDirectory: null,
      workerTools: tools,
      workerExecutionTarget: executionTarget,
      workerGrant: null,
    };
  }

  const worker = await requireActiveWorker(db, input.workspace.id, workerId);
  const { current } = input;
  if (current.workerId === workerId && current.workerDirectory !== null) {
    const granted = grantedChatWorkerTools(tools);
    const grant = current.workerGrant;
    const keepsGrant =
      grant !== null &&
      (current.workerExecutionTarget ?? null) === executionTarget &&
      grant.tools.length === granted.length &&
      grant.tools.every((tool, index) => tool === granted[index]);
    return {
      workerId,
      workerDirectory: current.workerDirectory,
      workerTools: tools,
      workerExecutionTarget: executionTarget,
      workerGrant: keepsGrant ? grant : null,
    };
  }

  return {
    workerId,
    workerDirectory: await deriveChatWorkerDirectory(db, worker, input.projectId),
    workerTools: tools,
    workerExecutionTarget: executionTarget,
    workerGrant: null,
  };
}

/**
 * The selection columns to change after the chat moved to `projectId`: its directory derived again
 * for the new Project, dropping any grant (it named the old directory). Nothing changes for
 * selections without a Worker, Workers no longer active, or an unchanged directory.
 */
export async function rederiveForProject(
  db: Database,
  chat: StoredWorkerSelection,
  projectId: string | null,
): Promise<Partial<StoredWorkerSelection>> {
  if (chat.workerId === null) return {};
  const [worker] = await db
    .select({ id: workers.id, tempDirectory: workers.tempDirectory })
    .from(workers)
    .where(and(eq(workers.id, chat.workerId), eq(workers.status, "active")));
  if (!worker) return {};
  const directory = await deriveChatWorkerDirectory(db, worker, projectId);
  if (directory === chat.workerDirectory) return {};
  return { workerDirectory: directory, workerGrant: null };
}

/**
 * The selection with the owner's signed standing grant attached. The signer names the Worker and
 * directory it saw, so a selection that changed meanwhile is refused instead of storing a grant for
 * the wrong target. Grants only move forward (`issuedAt` above the stored one), matching the
 * Worker's own high-water rule. The signature is verified by the Worker, not here.
 */
export function attachChatWorkerGrant(
  chat: StoredWorkerSelection,
  signed: { workerId: string; directory: string; grant: ChatWorkerGrant },
): StoredWorkerSelection {
  const { grant } = signed;
  const granted = grantedChatWorkerTools(chat.workerTools ?? []);
  if (
    chat.workerTools === null ||
    chat.workerId !== signed.workerId ||
    chat.workerDirectory !== signed.directory ||
    granted.length === 0 ||
    grant.tools.length !== granted.length ||
    grant.tools.some((tool, index) => tool !== granted[index]) ||
    grant.issuedAt <= (chat.workerGrant?.issuedAt ?? 0)
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "The Worker selection changed; authorize it again.",
    });
  }
  // The stored execution target rides along unchanged: the grant was signed for this selection.
  return { ...chat, workerExecutionTarget: chat.workerExecutionTarget, workerGrant: grant };
}
