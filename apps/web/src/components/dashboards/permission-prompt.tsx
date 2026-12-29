import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { getToolName } from "ai";
import {
  type DashboardAnswer,
  type DashboardPrompt,
  dashboardPromptSchema,
  MAX_ALWAYS_ALLOWED_DASHBOARDS,
} from "contracts/chatroom/dashboards";
import { RADIUM_COMMAND_TOOL_ID } from "contracts/chatroom/tools";
import type { ChatScope } from "contracts/chatroom/chat";
import { LayoutDashboardIcon } from "lucide-react";

import { ApprovalPromptShell, ExpiryCountdown } from "@/components/session/approval-gate";
import type { PendingApproval } from "@/components/session/message-parts";
import { Button } from "@/components/ui/button";
import { useTRPC } from "@/lib/use-trpc";
import { useDashboardTitle } from "./use-dashboard-titles";

/**
 * What a waiting call asks about a saved dashboard, from a Code Mode program or a virtual command.
 * The server resolved it, so the model cannot name one dashboard and touch another.
 */
export function dashboardPromptOf(part: PendingApproval): DashboardPrompt | undefined {
  if (part.codeModeInteraction) return part.codeModeInteraction.dashboard;
  if (getToolName(part) !== RADIUM_COMMAND_TOOL_ID || !part.approval.requestReason)
    return undefined;
  try {
    return dashboardPromptSchema.safeParse(JSON.parse(part.approval.requestReason)).data;
  } catch {
    return undefined;
  }
}

/**
 * Asks the person who sent the turn whether this chat's model may use a saved dashboard. It takes
 * the Composer's place like every approval, names the dashboard by the title this device
 * decrypted, and warns when other people can read the chat.
 */
export function DashboardPermissionPrompt({
  prompt,
  chatId,
  scope,
  otherReaders,
  expiresAt,
  onAnswer,
}: {
  prompt: DashboardPrompt;
  chatId: string;
  scope: ChatScope;
  otherReaders: boolean;
  expiresAt?: number;
  /** Resolves once the answer was delivered or refused; `canManage` is false for a bystander. */
  onAnswer: (answer: DashboardAnswer, canManage: boolean) => Promise<void>;
}) {
  const trpc = useTRPC();
  const {
    data: dashboard,
    error,
    isPending,
  } = useQuery(trpc.dashboards.get.queryOptions({ dashboard: prompt.dashboard }, { retry: false }));
  const { data: always } = useQuery(trpc.dashboards.alwaysAllowed.queryOptions({ chatId }));
  const title = useDashboardTitle(dashboard);
  const [isAnswering, setIsAnswering] = useState(false);

  const canManage = dashboard?.canManage === true && !error;
  const heading =
    prompt.action === "read"
      ? "Let the agent read this dashboard?"
      : "Let the agent change this dashboard?";
  const readers =
    scope === "workspace" ? "Everyone in the workspace" : "The people this chat is shared with";
  const isFull = (always?.length ?? 0) >= MAX_ALWAYS_ALLOWED_DASHBOARDS;

  async function answer(value: DashboardAnswer) {
    setIsAnswering(true);
    await onAnswer(value, canManage);
    setIsAnswering(false);
  }

  let detail =
    "The agent sees the dashboard's title and program. Changes are saved as a new revision you can undo.";
  if (prompt.action === "read") detail = "The agent sees the dashboard's title and program.";
  if (!isPending && !canManage) detail = "Only someone who manages this dashboard can allow it.";
  if (title?.state === "locked") detail = "Unlock this device to allow it.";

  return (
    <ApprovalPromptShell title={heading}>
      <div className="flex flex-col gap-3 p-3">
        <div className="flex items-start gap-2.5 px-1">
          <LayoutDashboardIcon className="mt-0.5 size-4 shrink-0 text-signal-awaiting" />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <p className="text-sm font-medium">{heading}</p>
            {title ? (
              <p className="truncate text-sm" title={title.text}>
                {title.text}
              </p>
            ) : null}
            <p className="text-[13px] text-muted-foreground">{detail}</p>
            {otherReaders && canManage ? (
              <p className="text-[13px] text-signal-awaiting">
                {readers} can read what the reply shows of it.
              </p>
            ) : null}
            {isFull ? (
              <p className="text-[13px] text-muted-foreground">
                This chat already always uses {MAX_ALWAYS_ALLOWED_DASHBOARDS} dashboards.
              </p>
            ) : null}
          </div>
          {expiresAt === undefined ? null : (
            <ExpiryCountdown expiresAt={expiresAt} outcome="Denies" />
          )}
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-2 py-2">
        <Button
          variant="outline"
          size="sm"
          disabled={isAnswering || isPending}
          onClick={() => void answer("deny")}
        >
          Deny
        </Button>
        {canManage ? (
          <>
            {isFull ? null : (
              <Button
                variant="outline"
                size="sm"
                disabled={isAnswering || title?.state !== "open"}
                onClick={() => void answer("always")}
              >
                Always allow in this chat
              </Button>
            )}
            <Button
              size="sm"
              disabled={isAnswering || title?.state !== "open"}
              onClick={() => void answer("once")}
            >
              Allow once
            </Button>
          </>
        ) : null}
      </div>
    </ApprovalPromptShell>
  );
}
