import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { DashboardView } from "contracts/chatroom/dashboards";
import { toast } from "sonner";

import { audienceLabels } from "@/components/harness/audience-menu";
import { GroupList, Row, RowBlock } from "@/components/harness/group-list";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { useWorkspacePeople } from "@/components/workspaces/use-workspace-people";
import { changeDashboardAudience } from "@/lib/crypto/dashboard-keys";
import { useKeyStatus } from "@/lib/crypto/use-key-status";
import { useTRPC, useTRPCClient } from "@/lib/use-trpc";
import { AudiencePicker, type DashboardAudience } from "./audience-picker";
import { ChatReference } from "./chat-reference";

/**
 * Who can open a dashboard, and which chats' agents may use it. The two are independent. Only the
 * creator changes the audience.
 */
export function DashboardAccessDialog({
  dashboard,
  isOpen,
  onOpenChange,
}: {
  dashboard: DashboardView;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={isOpen} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100svh-4rem)] grid-rows-[auto_minmax(0,1fr)_auto] gap-4 sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Dashboard access</DialogTitle>
          <DialogDescription>
            People you add can open the dashboard, but not the chat it came from.
          </DialogDescription>
        </DialogHeader>
        <AccessControls dashboard={dashboard} />
        <DialogFooter>
          <DialogClose asChild>
            <Button size="sm">Done</Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Mounted only while the dialog is open, so it always starts from the stored audience. */
function AccessControls({ dashboard }: { dashboard: DashboardView }) {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const queryClient = useQueryClient();
  const isUnlocked = useKeyStatus().state === "unlocked";
  const people = useWorkspacePeople(dashboard.workspace);
  const input = { dashboard: dashboard.id };
  const { data: keys } = useQuery(trpc.dashboards.keys.queryOptions(input));
  const { data: chats } = useQuery(trpc.dashboards.allowedChats.queryOptions(input));
  const [chosen, setChosen] = useState<DashboardAudience>();
  const [isBusy, setIsBusy] = useState(false);

  async function run(action: () => Promise<unknown>) {
    setIsBusy(true);
    try {
      await action();
      await queryClient.invalidateQueries(trpc.dashboards.pathFilter());
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Access was not changed.");
    } finally {
      setIsBusy(false);
    }
  }

  let audienceControl = (
    <span className="text-sm text-muted-foreground">{audienceLabels[dashboard.scope]}</span>
  );
  if (dashboard.isCreator && keys) {
    const audience = chosen ?? { scope: keys.scope, members: keys.members };
    audienceControl = (
      <>
        <AudiencePicker
          value={audience}
          people={people}
          disabled={isBusy || !isUnlocked}
          onChange={setChosen}
        />
        {chosen ? (
          <Button
            size="sm"
            disabled={isBusy}
            onClick={() =>
              void run(async () => {
                await changeDashboardAudience({ ...input, ...chosen });
                setChosen(undefined);
              })
            }
          >
            {isBusy ? <Spinner data-icon="inline-start" /> : null}
            Apply
          </Button>
        ) : null}
      </>
    );
  }

  return (
    <div className="-mx-6 flex min-h-0 flex-col gap-6 overflow-y-auto px-6">
      <GroupList title="People">
        <Row
          title="Audience"
          description={
            dashboard.isCreator ? undefined : `Only ${dashboard.creator.name} can change it.`
          }
        >
          {audienceControl}
        </Row>
      </GroupList>

      <GroupList title="Agents">
        <Row title="Agents in chats">
          <Select
            value={dashboard.agentsLocked ? "locked" : "ask"}
            disabled={isBusy}
            onValueChange={(value) =>
              void run(() =>
                client.dashboards.setLocked.mutate({ ...input, locked: value === "locked" }),
              )
            }
          >
            <SelectTrigger size="sm" aria-label="Agents in chats">
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end">
              <SelectItem value="ask">Ask first</SelectItem>
              <SelectItem value="locked">Locked</SelectItem>
            </SelectContent>
          </Select>
        </Row>
        {chats?.map(({ chat, user }) => (
          <Row
            key={`${chat.id}:${user.id}`}
            title={<ChatReference chat={chat} fallback="A chat you can't open" />}
            description={`Always allowed by ${user.name}`}
          >
            <Button
              variant="outline"
              size="sm"
              disabled={isBusy}
              onClick={() =>
                void run(() =>
                  client.dashboards.removeChat.mutate({
                    ...input,
                    chatId: chat.id,
                    userId: user.id,
                  }),
                )
              }
            >
              Remove
            </Button>
          </Row>
        ))}
        {chats?.length === 0 && !dashboard.agentsLocked ? (
          <RowBlock className="text-sm text-muted-foreground">
            No chat is always allowed. Agents ask each time.
          </RowBlock>
        ) : null}
      </GroupList>
      <p className="px-4 text-sm text-muted-foreground">
        Removing a chat does not change anyone&apos;s permission policy, which can still answer for
        them. Locking stops every agent and removes every chat.
      </p>
    </div>
  );
}
