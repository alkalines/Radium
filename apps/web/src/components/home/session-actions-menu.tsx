import { type FormEvent, useEffect, useState } from "react";
import {
  FolderInputIcon,
  FolderMinusIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  SparklesIcon,
  Trash2Icon,
} from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";

import { ProjectGlyph, type ProjectSummary } from "@/components/projects/project-glyph";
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
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";

import { openMessages, openQueue, sealTitle } from "@/lib/crypto/chat-content";
import { writableChatKey } from "@/lib/crypto/chat-keys";
import { getMessageText } from "@/components/session/message-parts";
import { useKeyStatus } from "@/lib/crypto/use-key-status";
import { signAcpCommand } from "@/components/session/acp/acp-crypto";
import { KeysLockedError } from "@/lib/crypto/key-manager";
import { WorkerNotPairedError } from "@/lib/crypto/workers";
import { useTRPC, useTRPCClient } from "@/lib/use-trpc";

/** Matches the backend's title length limit for user-chosen titles. */
const maxTitleLength = 32;

/** Radio value for "No project"; Project ids never collide with it. */
const noProject = "none";

/** What the actions need to know about one session; Home rows satisfy it. */
export type SessionActionsTarget = {
  id: string;
  workspace: string;
  e2eeId: string;
  title?: string;
  pinnedAt: number | null;
  project: string | null;
  /** The agent of an ACP session; `null` for built-in sessions. */
  agent: { agentId: string; name: string; workerId: string } | null;
};

/**
 * The `…` menu of a Home session Row (`docs/Interface_Design.md` §5.1): Pin, Rename, Regenerate
 * title, Move to project, Delete. Rendered for sessions the user manages (`canManage`). The
 * server re-checks every mutation; a refusal is shown as a toast.
 * Moving to a Project (or out of one) asks for confirmation first, since the session's next turns
 * run in the target's context; this menu is the only place a saved session changes Project.
 * `projects` is the workspace's Project list, passed in once by Home rather than queried per Row.
 * The trigger is revealed by the Row on hover/focus and stays visible while open.
 */
export function SessionActionsMenu({
  session,
  projects,
}: {
  session: SessionActionsTarget;
  projects: ProjectSummary[];
}) {
  const client = useTRPCClient();
  const trpc = useTRPC();
  const keyStatus = useKeyStatus();
  const isUnlocked = keyStatus.state === "unlocked";
  const [isRenameOpen, setIsRenameOpen] = useState(false);
  const [isDeleteOpen, setIsDeleteOpen] = useState(false);
  const [deleteInAgentStep, setDeleteInAgentStep] = useState(false);
  const { data: acpSession, error: acpSessionError } = useQuery(
    trpc.acp.session.queryOptions(
      { chatId: session.id },
      { enabled: isDeleteOpen && Boolean(session.agent) },
    ),
  );
  // The target outlives the open state so the dialog keeps its text while it animates closed.
  const [moveTarget, setMoveTarget] = useState<{ id: string | null; name: string } | null>(null);
  const [isMoveOpen, setIsMoveOpen] = useState(false);
  const [title, setTitle] = useState(session.title?.trim() ?? "");
  const [pendingAction, setPendingAction] = useState<string | null>(null);

  // Reopening Rename starts from the current title, including one regenerated meanwhile.
  useEffect(() => {
    if (!isRenameOpen) setTitle(session.title?.trim() ?? "");
  }, [session.title, isRenameOpen]);
  useEffect(() => {
    if (!isUnlocked) {
      setTitle("");
      setIsRenameOpen(false);
    }
  }, [isUnlocked]);

  const isBusy = pendingAction !== null;
  const displayTitle = session.title?.trim() || "Untitled session";
  const currentProject = projects.find((project) => project.id === session.project);

  /** Runs one action; a throw is shown as a toast. */
  async function run(action: string, mutate: () => Promise<unknown>) {
    setPendingAction(action);
    try {
      await mutate();
      return true;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Session action failed.");
      return false;
    } finally {
      setPendingAction(null);
    }
  }

  async function togglePinned() {
    const isPinned = session.pinnedAt !== null;
    const succeeded = await run("pin", () =>
      client.chats.setPinned.mutate({ chatId: session.id, pinned: !isPinned }),
    );
    if (succeeded) toast.success(isPinned ? "Session unpinned." : "Session pinned.");
  }

  /** The server cannot read the history: the first prompt is opened here and sent once. */
  async function regenerate() {
    const succeeded = await run("regenerate", async () => {
      const context = {
        workspaceId: session.workspace,
        e2eeId: session.e2eeId,
        chatId: session.id,
      };
      const content = await client.chats.messages.query({ chatId: session.id });
      const { messages } = await openMessages(content.entries, content.capsules, context);
      const firstUser = messages.find((message) => message.role === "user");
      let prompt = firstUser ? getMessageText(firstUser) : undefined;
      if (!prompt?.trim()) {
        const { sealedQueue } = await client.chats.get.query({ chatId: session.id });
        prompt = sealedQueue ? (await openQueue(sealedQueue, context)).text : undefined;
      }
      if (!prompt?.trim()) {
        throw new Error("No user message to generate a title from.");
      }
      await client.chats.regenerateTitle.mutate({
        chatId: session.id,
        prompt: prompt.slice(0, 8000),
      });
    });
    if (succeeded) toast.success("Session title regenerated.");
  }

  /** Picking a Project only stages the move; `confirmMove` applies it. */
  function requestMove(value: string) {
    if (value === (session.project ?? noProject)) return;
    const target = projects.find((project) => project.id === value) ?? null;
    setMoveTarget({ id: target?.id ?? null, name: target?.name ?? "No project" });
    setIsMoveOpen(true);
  }

  async function confirmMove() {
    if (!moveTarget) return;
    const succeeded = await run("move", () =>
      client.chats.setProject.mutate({ chatId: session.id, project: moveTarget.id }),
    );
    if (!succeeded) return;
    if (moveTarget.id) {
      toast.success(`Moved to ${moveTarget.name}.`);
    } else {
      toast.success("Removed from its project.");
    }
    setIsMoveOpen(false);
  }

  async function submitRename(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = title.trim();
    if (!trimmed) return;

    const succeeded = await run("rename", async () => {
      const chatKey = await writableChatKey(session.id);
      await client.chats.rename.mutate({
        chatId: session.id,
        sealedTitle: await sealTitle({ title: trimmed }, chatKey),
      });
    });
    if (succeeded) {
      toast.success("Session renamed.");
      setIsRenameOpen(false);
    }
  }

  async function confirmDelete(deleteInAgent = false) {
    if (session.agent && acpSession?.capabilities?.delete && !deleteInAgentStep) {
      setDeleteInAgentStep(true);
      return;
    }
    // An open Tab for this session drops itself once the chat is gone (spec §4). The agent-side
    // close/delete is a command signed here: the chat row is gone when the Worker sees it, so the
    // command carries the session it targets. A session the agent never created has nothing to close.
    // If the command cannot be signed (Worker not paired or revoked, keys locked) the chat is still
    // deleted in Radium (the Worker's idle stop closes the agent session); "Delete in both" instead
    // shows the error and keeps "Radium only" on offer.
    const succeeded = await run("delete", async () => {
      let signed = null;
      if (acpSession?.sessionId) {
        try {
          signed = await signAcpCommand({
            workspaceId: session.workspace,
            workerId: acpSession.workerId,
            chatId: session.id,
            command: {
              kind: deleteInAgent && acpSession.capabilities?.delete ? "delete" : "close",
              agentId: acpSession.agentId,
              profile: acpSession.profile,
              sessionId: acpSession.sessionId,
              cwd: acpSession.cwd,
            },
          });
        } catch (error) {
          const unavailable =
            error instanceof WorkerNotPairedError || error instanceof KeysLockedError;
          if (deleteInAgent || !unavailable) throw error;
        }
      }
      await client.chats.delete.mutate({
        chatId: session.id,
        ...(signed ? { acp: { deleteInAgent, signed } } : {}),
      });
    });
    if (succeeded) {
      toast.success("Session deleted.");
      setIsDeleteOpen(false);
      setDeleteInAgentStep(false);
    }
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={`${displayTitle} actions`}
            className="relative opacity-0 group-hover/session:opacity-100 group-focus-within/session:opacity-100 data-[state=open]:opacity-100"
          >
            <MoreHorizontalIcon />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-60">
          <DropdownMenuGroup>
            <DropdownMenuItem disabled={isBusy} onSelect={() => void togglePinned()}>
              {session.pinnedAt !== null ? <PinOffIcon /> : <PinIcon />}
              {session.pinnedAt !== null ? "Unpin" : "Pin"}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={isBusy || !isUnlocked}
              onSelect={() => setIsRenameOpen(true)}
            >
              <PencilIcon />
              Rename
            </DropdownMenuItem>
            {/* ACP prompts are not stored in Radium, so there is no first message to title from. */}
            {session.agent ? null : (
              <DropdownMenuItem disabled={isBusy || !isUnlocked} onSelect={() => void regenerate()}>
                <SparklesIcon />
                Regenerate title
              </DropdownMenuItem>
            )}
            <DropdownMenuSub>
              <DropdownMenuSubTrigger disabled={isBusy}>
                <FolderInputIcon />
                Move to project
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="max-h-72 w-56 overflow-y-auto">
                <DropdownMenuRadioGroup
                  value={session.project ?? noProject}
                  onValueChange={requestMove}
                >
                  <DropdownMenuRadioItem value={noProject}>
                    <FolderMinusIcon />
                    No project
                  </DropdownMenuRadioItem>
                  {projects.length > 0 ? <DropdownMenuSeparator /> : null}
                  {projects.map((project) => (
                    <DropdownMenuRadioItem key={project.id} value={project.id}>
                      <ProjectGlyph project={project} />
                      <span className="truncate">{project.name}</span>
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuItem
              variant="destructive"
              disabled={isBusy}
              onSelect={() => setIsDeleteOpen(true)}
            >
              <Trash2Icon />
              Delete
            </DropdownMenuItem>
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog open={isRenameOpen} onOpenChange={setIsRenameOpen}>
        <DialogContent className="sm:max-w-sm">
          <form onSubmit={(event) => void submitRename(event)} className="contents">
            <DialogHeader>
              <DialogTitle>Rename session</DialogTitle>
              <DialogDescription>A short title for Home and the Tab strip.</DialogDescription>
            </DialogHeader>
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor={`session-title-${session.id}`}>Title</FieldLabel>
                <Input
                  id={`session-title-${session.id}`}
                  value={title}
                  maxLength={maxTitleLength}
                  autoFocus
                  onChange={(event) => setTitle(event.target.value)}
                />
              </Field>
            </FieldGroup>
            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="outline">
                  Cancel
                </Button>
              </DialogClose>
              <Button type="submit" disabled={isBusy || !title.trim()}>
                Save
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={isDeleteOpen}
        onOpenChange={(open) => {
          if (!isBusy) {
            setIsDeleteOpen(open);
            if (!open) setDeleteInAgentStep(false);
          }
        }}
      >
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {deleteInAgentStep
                ? `Also delete this session in ${acpSession?.agentName ?? "the agent"}?`
                : "Delete session?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {deleteInAgentStep
                ? "This conversation will disappear from the agent and other clients such as Zed. You can instead remove it from Radium only."
                : `This removes “${displayTitle}” and its messages. This cannot be undone.`}
              {acpSessionError ? (
                <span className="mt-2 block text-destructive">
                  {`Could not load the agent session: ${acpSessionError.message}. Close this dialog and try again.`}
                </span>
              ) : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isBusy}>Cancel</AlertDialogCancel>
            {deleteInAgentStep ? (
              <Button variant="outline" disabled={isBusy} onClick={() => void confirmDelete(false)}>
                Radium only
              </Button>
            ) : null}
            <AlertDialogAction
              variant="destructive"
              disabled={isBusy || Boolean(acpSessionError) || Boolean(session.agent && !acpSession)}
              onClick={(event) => {
                // Stay open until the mutation settles so a refusal is visible in context.
                event.preventDefault();
                void confirmDelete(deleteInAgentStep);
              }}
            >
              {deleteInAgentStep ? "Delete in both" : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={isMoveOpen}
        onOpenChange={(open) => {
          if (!open && !isBusy) setIsMoveOpen(false);
        }}
      >
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {moveTarget?.id === null ? "Remove from project?" : "Move session?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {moveTarget?.id === null
                ? `Remove “${displayTitle}” from ${currentProject?.name ?? "its project"}? Its next turns run without that project's context.`
                : `Move “${displayTitle}” to ${moveTarget?.name}? Its next turns run in that project's context.`}{" "}
              Existing messages are kept.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isBusy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={isBusy}
              onClick={(event) => {
                // Stay open until the mutation settles so a refusal is visible in context.
                event.preventDefault();
                void confirmMove();
              }}
            >
              {moveTarget?.id === null ? "Remove from project" : "Move"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
