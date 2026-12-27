import type { ChatScope } from "contracts/chatroom/chat";
import {
  type DashboardDraft,
  dashboardMetadataSchema,
  type PermissionPolicy,
} from "contracts/chatroom/dashboards";

/*
 * When this browser acts for the person under their permission policy. The server treats an
 * automatic answer like a click, so nothing here grants anything.
 */

/** Whether someone other than `userId` can open a chat. */
export function hasOtherReaders(
  chat: { scope: ChatScope; creatorId: string; members: readonly string[] },
  userId: string,
): boolean {
  if (chat.scope === "personal") return false;
  if (chat.scope === "workspace") return true;
  return [chat.creatorId, ...chat.members].some((reader) => reader !== userId);
}

/** What this Tab knows when it could act. `otherReaders` is true until the chat's readers load. */
type Situation = {
  policy: PermissionPolicy | undefined;
  isUnlocked: boolean;
  otherReaders: boolean;
};

/** Whether prompts to read or change a saved dashboard are answered with Allow once. */
export function answersAutomatically({ policy, isUnlocked, otherReaders }: Situation): boolean {
  return policy?.editDashboards === "allow" && isUnlocked && !otherReaders;
}

/** How a reply this Tab was receiving ended, as `useChat` reports it. */
type ReplyEnd = {
  isAbort: boolean;
  isDisconnect: boolean;
  isError: boolean;
  finishReason?: string;
};

/**
 * The draft to save after a reply, if any: the last one it wrote. Only a reply that finished
 * normally counts. One paused for an answer, stopped or cut off at a limit has another reason.
 * In a chat with other readers it must also be this person's own turn (`isOwnTurn`).
 */
export function draftToSave(
  metadata: unknown,
  end: ReplyEnd,
  { policy, isUnlocked, otherReaders, isOwnTurn }: Situation & { isOwnTurn: boolean },
): DashboardDraft | undefined {
  if (policy?.createDashboards !== "allow" || !isUnlocked) return undefined;
  if (otherReaders && !isOwnTurn) return undefined;
  if (end.isAbort || end.isDisconnect || end.isError || end.finishReason !== "stop") {
    return undefined;
  }
  return dashboardMetadataSchema.safeParse(metadata).data?.dashboardDrafts?.at(-1);
}

/**
 * Runs `act` in one Tab of this browser when several show the same chat. The Tab that acted keeps
 * the claim until it closes, so a Tab that notices later does not act again.
 */
export async function inOneTab(claim: string, act: () => Promise<void>): Promise<void> {
  // Absent outside secure contexts, where the server still accepts only one answer.
  const locks: LockManager | undefined = navigator.locks;
  if (!locks) return act();
  const acted = Promise.withResolvers<void>();
  void locks.request(claim, { ifAvailable: true }, async (lock) => {
    if (!lock) return acted.resolve();
    try {
      await act();
    } catch (error) {
      return acted.reject(error);
    }
    acted.resolve();
    await new Promise<never>(() => {});
  });
  await acted.promise;
}
