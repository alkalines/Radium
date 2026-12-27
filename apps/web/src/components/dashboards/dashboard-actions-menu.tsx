import { type FormEvent, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { type DashboardView, MAX_DASHBOARD_TITLE_LENGTH } from "contracts/chatroom/dashboards";
import {
  HistoryIcon,
  MessageSquareTextIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PowerIcon,
  PowerOffIcon,
  Trash2Icon,
  UsersIcon,
} from "lucide-react";
import { toast } from "sonner";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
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
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { newTabId } from "@/components/window/window-tabs";
import { useWorkspace } from "@/components/workspaces/workspace-provider";
import { reviseDashboard } from "@/lib/crypto/dashboard-keys";
import { useTRPC, useTRPCClient } from "@/lib/use-trpc";
import { DashboardAccessDialog } from "./access-dialog";
import { DashboardHistoryDialog } from "./history-dialog";
import type { OpenedTitle } from "./use-dashboard-titles";

type OpenDialog = "rename" | "access" | "history" | "delete";

/**
 * The `…` menu of a dashboard its reader manages, on Home, on the dashboard's page and in
 * Settings. The server checks every action again.
 */
export function DashboardActionsMenu({
  dashboard,
  title,
  triggerClassName,
  onDeleted,
}: {
  dashboard: DashboardView;
  title: OpenedTitle;
  triggerClassName?: string;
  onDeleted?: () => void;
}) {
  const navigate = useNavigate();
  const trpc = useTRPC();
  const client = useTRPCClient();
  const queryClient = useQueryClient();
  const { workspaceId, setWorkspace } = useWorkspace();
  const [openDialog, setOpenDialog] = useState<OpenDialog>();
  const [name, setName] = useState("");
  const [isBusy, setIsBusy] = useState(false);
  const isTitleOpen = title.state === "open";

  /** Runs one action; a failure is shown as a toast. */
  async function run(action: () => Promise<unknown>): Promise<boolean> {
    setIsBusy(true);
    try {
      await action();
      await queryClient.invalidateQueries(trpc.dashboards.pathFilter());
      return true;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The dashboard was not changed.");
      return false;
    } finally {
      setIsBusy(false);
    }
  }

  async function rename(event: FormEvent) {
    event.preventDefault();
    const next = name.trim();
    if (!next) return;
    if (next !== title.text) {
      const isRenamed = await run(() =>
        reviseDashboard(dashboard.id, "rename", (latest) => ({ ...latest, title: next })),
      );
      if (!isRenamed) return;
    }
    setOpenDialog(undefined);
  }

  async function remove() {
    const isDeleted = await run(() => client.dashboards.delete.mutate({ dashboard: dashboard.id }));
    if (!isDeleted) return;
    setOpenDialog(undefined);
    onDeleted?.();
  }

  function editInChat() {
    // A new session belongs to the current workspace, and only this one's chats can be allowed.
    if (dashboard.workspace !== workspaceId) setWorkspace(dashboard.workspace);
    void navigate({ to: "/chat", search: { draft: newTabId(), dashboard: dashboard.id } });
  }

  const onOpenChange = (open: boolean) => {
    if (!open) setOpenDialog(undefined);
  };

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={`${title.text} actions`}
            className={triggerClassName}
          >
            <MoreHorizontalIcon />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-52">
          <DropdownMenuItem
            disabled={!dashboard.enabled || dashboard.agentsLocked}
            onSelect={editInChat}
          >
            <MessageSquareTextIcon />
            Edit in a chat
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={isBusy || !isTitleOpen}
            onSelect={() => {
              setName(title.text);
              setOpenDialog("rename");
            }}
          >
            <PencilIcon />
            Rename
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setOpenDialog("access")}>
            <UsersIcon />
            Access
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setOpenDialog("history")}>
            <HistoryIcon />
            History
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            disabled={isBusy}
            onSelect={() =>
              void run(() =>
                client.dashboards.setEnabled.mutate({
                  dashboard: dashboard.id,
                  enabled: !dashboard.enabled,
                }),
              )
            }
          >
            {dashboard.enabled ? <PowerOffIcon /> : <PowerIcon />}
            {dashboard.enabled ? "Turn off" : "Turn on"}
          </DropdownMenuItem>
          <DropdownMenuItem
            variant="destructive"
            disabled={isBusy}
            onSelect={() => setOpenDialog("delete")}
          >
            <Trash2Icon />
            Delete
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog open={openDialog === "rename"} onOpenChange={onOpenChange}>
        <DialogContent className="sm:max-w-md">
          <form onSubmit={(event) => void rename(event)} className="flex flex-col gap-6">
            <DialogHeader>
              <DialogTitle>Rename dashboard</DialogTitle>
              <DialogDescription>Its link and audience stay the same.</DialogDescription>
            </DialogHeader>
            <Field>
              <FieldLabel htmlFor={`dashboard-title-${dashboard.id}`}>Title</FieldLabel>
              <Input
                id={`dashboard-title-${dashboard.id}`}
                value={name}
                maxLength={MAX_DASHBOARD_TITLE_LENGTH}
                onChange={(event) => setName(event.target.value)}
              />
            </Field>
            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="outline">
                  Cancel
                </Button>
              </DialogClose>
              <Button type="submit" disabled={isBusy || !name.trim()}>
                Rename
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <DashboardAccessDialog
        dashboard={dashboard}
        isOpen={openDialog === "access"}
        onOpenChange={onOpenChange}
      />
      <DashboardHistoryDialog
        dashboard={dashboard}
        isOpen={openDialog === "history"}
        onOpenChange={onOpenChange}
      />

      <AlertDialog open={openDialog === "delete"} onOpenChange={onOpenChange}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete “{title.text}”?</AlertDialogTitle>
            <AlertDialogDescription>
              Its link stops working for everyone and its history is deleted. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={isBusy}
              onClick={(event) => {
                // Stays open until the server confirms, so a failure keeps the question.
                event.preventDefault();
                void remove();
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
