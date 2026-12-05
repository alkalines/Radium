import type { ChatInterruption } from "contracts/chatroom/chat";
import type { SessionNotificationKind } from "contracts/notifications/contract";

import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import { announceNotification, notifyBestEffort } from "./notify";

type MessagePart = { type: string; state?: unknown; toolName?: unknown };

/** What the end of one Chatroom request reports (`toUIMessageStream`'s `onEnd`). */
export type ChatRequestEnd = {
  /** How the request left its chat (`interrupted` when stopped, `failed` on an error). */
  interruption: ChatInterruption | null;
  outcomeStatus: string;
  responseMessage: { role: string; parts: readonly MessagePart[] };
};

function toolName(part: MessagePart): string | undefined {
  if (part.type === "dynamic-tool") {
    return typeof part.toolName === "string" ? part.toolName : undefined;
  }
  return part.type.startsWith("tool-") ? part.type.slice("tool-".length) : undefined;
}

/**
 * Which notification, if any, the end of one Chatroom request deserves. A stopped or abandoned
 * request notifies nobody: the user stopped it or closed the Tab running it. Pending approvals
 * and questions mirror the web client's `getPendingApprovals`/`getPendingQuestions`
 * (`apps/web/src/components/session/message-parts.ts`), so the notification matches the prompt
 * the Session shows. Reaching the step cap counts as a normal end.
 */
export function sessionNotificationKind(end: ChatRequestEnd): SessionNotificationKind | undefined {
  if (end.interruption === "interrupted") return undefined;
  if (end.interruption === "failed") return "session_failed";

  const parts = end.responseMessage.role === "assistant" ? end.responseMessage.parts : [];
  if (parts.some((part) => toolName(part) !== undefined && part.state === "approval-requested")) {
    return "session_approval";
  }
  if (parts.some((part) => toolName(part) === "question" && part.state === "input-available")) {
    return "session_question";
  }
  return end.outcomeStatus === "completed" ? "session_finished" : undefined;
}

/**
 * Notifies the user who sent a Session's request, outside any transaction of the caller (the
 * Chatroom turn end): never throws, so the saved turn is never failed by an alert.
 */
export async function notifySession(
  deps: { db: Database; kv: Kv },
  input: {
    userId: string;
    workspaceId: string;
    chatId: string;
    kind: SessionNotificationKind;
  },
): Promise<void> {
  await announceNotification(deps.kv, await notifyBestEffort(deps.db, input));
}
