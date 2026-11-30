import { useEffect, useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArchiveIcon, PlusIcon, RotateCcwIcon, UsersIcon, XIcon } from "lucide-react";
import { toast } from "sonner";

import type { TileColorName, WorkspaceIconName } from "contracts/workspaces/appearance";
import type {
  WorkspaceMember,
  WorkspaceSummary as WorkspaceRow,
} from "contracts/workspaces/workspace";
import { GroupList, Row, RowBlock } from "@/components/harness/group-list";
import { ProjectTile } from "@/components/harness/project-tile";
import { TileAppearanceFields } from "@/components/harness/tile-appearance-fields";
import { WorkspacePageHeader, ownerOnlyNotice } from "@/components/settings/workspace-page-header";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { WorkspaceIcon } from "./workspace-icon";
import { useWorkspace, type WorkspaceSummary } from "./workspace-provider";
import { WorkspaceKeys } from "./workspace-keys";
import { createKeyedWorkspace } from "@/lib/crypto/workspace-keys";
import { setEncryptedName } from "@/lib/crypto/names";
import { useDecryptedNames } from "@/lib/crypto/use-decrypted-names";
import { useTRPC, useTRPCClient } from "@/lib/use-trpc";

const NO_WORKSPACES: WorkspaceRow[] = [];
const NO_MEMBERS: WorkspaceMember[] = [];

/**
 * General settings of the current workspace (`docs/Interface_Design.md` §5.2): its name, its
 * appearance (tile icon and color, saved on pick), member access (owner-only), workspace
 * creation, archived workspaces to restore, and archiving the current one. Switching between
 * workspaces lives in the tab-strip switcher. Members see the current workspace without editing
 * controls.
 */
export function WorkspaceManagement() {
  const { workspaces, workspace, workspaceId, isLoading, error, setWorkspace } = useWorkspace();
  const trpc = useTRPC();
  const client = useTRPCClient();
  const queryClient = useQueryClient();
  // The server also announces every change on the live feed; refreshing here makes the page's own edits land at once.
  const refreshWorkspaces = () => queryClient.invalidateQueries(trpc.workspaces.pathFilter());
  const mutation = { onSuccess: refreshWorkspaces };
  const setWorkspaceColor = useMutation(trpc.workspaces.setColor.mutationOptions(mutation));
  const archiveWorkspace = useMutation(trpc.workspaces.archive.mutationOptions(mutation));
  const restoreWorkspace = useMutation(trpc.workspaces.restore.mutationOptions(mutation));
  const addMember = useMutation(trpc.workspaces.addMember.mutationOptions(mutation));
  const removeMember = useMutation(trpc.workspaces.removeMember.mutationOptions(mutation));
  const ownedWorkspaceCount = workspaces.filter((item) => item.role === "owner").length;
  const isOwner = workspace?.role === "owner";

  const { data: archivedData, error: archivedError } = useQuery(
    trpc.workspaces.listArchived.queryOptions(),
  );
  const { data: membersData, error: membersError } = useQuery(
    trpc.workspaces.members.queryOptions(
      { workspace: workspaceId ?? "" },
      { enabled: isOwner && workspaceId !== undefined },
    ),
  );
  const archived = useDecryptedNames(archivedData ?? NO_WORKSPACES, "workspaces");
  const members = membersData ?? NO_MEMBERS;

  const [nameDialog, setNameDialog] = useState<"create" | "rename" | null>(null);
  const [renameTarget, setRenameTarget] = useState<WorkspaceSummary | null>(null);
  const [archiveTarget, setArchiveTarget] = useState<WorkspaceSummary | null>(null);
  const [isAppearanceOpen, setIsAppearanceOpen] = useState(false);
  const [name, setName] = useState("");
  const [memberEmail, setMemberEmail] = useState("");
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const workspaceIdRef = useRef(workspaceId);

  useEffect(() => {
    workspaceIdRef.current = workspaceId;
  }, [workspaceId]);

  function openCreate() {
    if (pendingAction) return;
    setName("");
    setRenameTarget(null);
    setNameDialog("create");
  }

  function openRename(target: WorkspaceSummary) {
    if (pendingAction) return;
    setName(target.name);
    setRenameTarget(target);
    setNameDialog("rename");
  }

  async function submitName(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || pendingAction) return;

    setPendingAction("name");
    try {
      if (nameDialog === "create") {
        const created = await createKeyedWorkspace(client, trimmed);
        await refreshWorkspaces();
        setWorkspace(created);
        toast.success("Workspace created.");
      } else if (renameTarget) {
        await setEncryptedName({
          client,
          target: renameTarget.id,
          workspace: renameTarget.id,
          table: "workspaces",
          current: renameTarget.sealedName,
          name: trimmed === renameTarget.name ? undefined : trimmed,
        });
        await refreshWorkspaces();
        toast.success("Workspace renamed.");
      }
      setNameDialog(null);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to update workspace.");
    } finally {
      setPendingAction(null);
    }
  }

  async function confirmArchive() {
    if (!archiveTarget || pendingAction) return;
    setPendingAction("archive");
    try {
      await archiveWorkspace.mutateAsync({ workspace: archiveTarget.id });
      setArchiveTarget(null);
      toast.success("Workspace archived.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to archive workspace.");
    } finally {
      setPendingAction(null);
    }
  }

  // Appearance saves on every pick so the tile in the row (and the Tab strip) previews it live;
  // the popover stays open to pick the other attribute.
  async function saveAppearance(change: { icon: WorkspaceIconName } | { color: TileColorName }) {
    if (!workspace || pendingAction) return;
    setPendingAction("appearance");
    try {
      if ("icon" in change) {
        await setEncryptedName({
          client,
          target: workspace.id,
          workspace: workspace.id,
          table: "workspaces",
          current: workspace.sealedName,
          icon: change.icon,
        });
        await refreshWorkspaces();
      } else {
        await setWorkspaceColor.mutateAsync({ workspace: workspace.id, color: change.color });
      }
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Failed to update workspace appearance.",
      );
    } finally {
      setPendingAction(null);
    }
  }

  async function restore(target: WorkspaceSummary) {
    if (pendingAction) return;
    const workspaceAtStart = workspaceId;
    setPendingAction(target.id);
    try {
      await restoreWorkspace.mutateAsync({ workspace: target.id });
      if (workspaceIdRef.current === workspaceAtStart) setWorkspace(target.id);
      toast.success("Workspace restored.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to restore workspace.");
    } finally {
      setPendingAction(null);
    }
  }

  async function addWorkspaceMember(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const email = memberEmail.trim();
    if (!workspaceId || !isOwner || !email || pendingAction) return;
    setPendingAction("add-member");
    try {
      await addMember.mutateAsync({ workspace: workspaceId, email });
      setMemberEmail("");
      toast.success("Member added.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to add member.");
    } finally {
      setPendingAction(null);
    }
  }

  async function removeWorkspaceMember(userId: string) {
    if (!workspaceId || !isOwner || pendingAction) return;
    setPendingAction(userId);
    try {
      await removeMember.mutateAsync({ workspace: workspaceId, userId });
      toast.success("Member removed.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to remove member.");
    } finally {
      setPendingAction(null);
    }
  }

  const canCreate =
    !isLoading && workspaces.length > 0 && error === null && pendingAction === null;

  return (
    <>
      <WorkspacePageHeader
        title="General"
        description={
          isOwner || !workspace
            ? "Keep models, credentials, settings, and conversations separated by context."
            : ownerOnlyNotice
        }
        action={
          <Button variant="outline" size="sm" onClick={openCreate} disabled={!canCreate}>
            <PlusIcon data-icon="inline-start" />
            New workspace
          </Button>
        }
      />

      {workspace ? (
        <GroupList title="Workspace">
          <Row title="Name" description={workspace.name} tag={isOwner ? undefined : "Member"}>
            {isOwner ? (
              <Button
                variant="outline"
                size="sm"
                disabled={pendingAction !== null}
                onClick={() => openRename(workspace)}
              >
                Rename
              </Button>
            ) : null}
          </Row>
        </GroupList>
      ) : null}

      {workspace ? (
        <GroupList title="Appearance">
          <Row
            leading={
              <ProjectTile color={workspace.color}>
                <WorkspaceIcon name={workspace.icon} />
              </ProjectTile>
            }
            title="Icon and color"
            description={
              isOwner
                ? "Shown in the Tab strip, Home, and Settings."
                : "Shown in the Tab strip, Home, and Settings. Set by the workspace owner."
            }
          >
            {isOwner ? (
              <Popover
                open={isAppearanceOpen}
                onOpenChange={(open) => !pendingAction && setIsAppearanceOpen(open)}
              >
                <PopoverTrigger asChild>
                  <Button variant="outline" size="sm">
                    Change
                  </Button>
                </PopoverTrigger>
                <PopoverContent
                  align="end"
                  className="w-64"
                  aria-labelledby="workspace-appearance-title"
                  aria-describedby="workspace-appearance-description"
                >
                  <PopoverHeader>
                    <PopoverTitle id="workspace-appearance-title">Appearance</PopoverTitle>
                    <PopoverDescription id="workspace-appearance-description">
                      Choose a color and an icon for {workspace.name}.
                    </PopoverDescription>
                  </PopoverHeader>
                  <TileAppearanceFields
                    color={workspace.color}
                    icon={workspace.icon}
                    disabled={pendingAction !== null}
                    onColorChange={(color) => void saveAppearance({ color })}
                    onIconChange={(icon) => void saveAppearance({ icon })}
                  />
                </PopoverContent>
              </Popover>
            ) : null}
          </Row>
        </GroupList>
      ) : null}

      {workspace ? (
        <GroupList
          title="Members"
          description={`People with access to ${workspace.name}. Personal chats stay private to their creator.`}
        >
          {isOwner ? (
            <>
              <RowBlock>
                <form onSubmit={addWorkspaceMember}>
                  <FieldGroup>
                    <Field>
                      <FieldLabel htmlFor="workspace-member-email">Add member by email</FieldLabel>
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                        <Input
                          id="workspace-member-email"
                          type="email"
                          autoComplete="off"
                          placeholder="teammate@example.com"
                          value={memberEmail}
                          disabled={pendingAction !== null}
                          onChange={(event) => setMemberEmail(event.target.value)}
                        />
                        <Button
                          type="submit"
                          variant="outline"
                          className="w-full sm:w-auto"
                          disabled={!memberEmail.trim() || pendingAction !== null}
                        >
                          {pendingAction === "add-member" ? (
                            <Spinner data-icon="inline-start" />
                          ) : (
                            <UsersIcon data-icon="inline-start" />
                          )}
                          Add member
                        </Button>
                      </div>
                      <FieldDescription>
                        The person must already have a registered Radium account. Access is granted
                        immediately; no invitation is sent.
                      </FieldDescription>
                    </Field>
                  </FieldGroup>
                </form>
              </RowBlock>
              <MemberRows
                members={members}
                isLoading={membersData === undefined}
                hasError={Boolean(membersError)}
                pendingAction={pendingAction}
                onRemove={(userId) => void removeWorkspaceMember(userId)}
              />
            </>
          ) : (
            <RowBlock>
              <p className="text-sm text-muted-foreground">
                Only the workspace owner can see and change member access.
              </p>
            </RowBlock>
          )}
        </GroupList>
      ) : null}
      {workspaceId ? <WorkspaceKeys workspaceId={workspaceId} /> : null}

      {archivedData === undefined || archivedError || archived.length > 0 ? (
        <GroupList
          title="Archived"
          description="Restore an archived workspace and its configuration."
        >
          <ArchivedRows
            archived={archived}
            isLoading={archivedData === undefined}
            hasError={Boolean(archivedError)}
            pendingAction={pendingAction}
            onRestore={(target) => void restore(target)}
          />
        </GroupList>
      ) : null}

      {/* Archiving is rare and disruptive, so it sits alone at the end, away from routine edits. */}
      {workspace && isOwner ? (
        <GroupList>
          <Row
            icon={ArchiveIcon}
            title="Archive workspace"
            description={
              ownedWorkspaceCount <= 1
                ? "Your only owned workspace cannot be archived."
                : "Hide it from the workspace list. You can restore it here later."
            }
          >
            <Button
              variant="outline"
              size="sm"
              className="text-destructive"
              disabled={ownedWorkspaceCount <= 1 || pendingAction !== null}
              onClick={() => setArchiveTarget(workspace)}
            >
              Archive
            </Button>
          </Row>
        </GroupList>
      ) : null}

      <Dialog
        open={nameDialog !== null}
        onOpenChange={(open) => !open && !pendingAction && setNameDialog(null)}
      >
        <DialogContent className="sm:max-w-sm">
          <form onSubmit={submitName} className="contents">
            <DialogHeader>
              <DialogTitle>
                {nameDialog === "rename" ? "Rename workspace" : "New workspace"}
              </DialogTitle>
              <DialogDescription>
                Workspaces keep provider credentials, API keys, settings, and chats separate.
              </DialogDescription>
            </DialogHeader>
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="workspace-name">Name</FieldLabel>
                <Input
                  id="workspace-name"
                  autoFocus
                  maxLength={80}
                  value={name}
                  disabled={pendingAction !== null}
                  placeholder="Personal workspace"
                  onChange={(event) => setName(event.target.value)}
                />
              </Field>
            </FieldGroup>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setNameDialog(null)}
                disabled={pendingAction !== null}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={pendingAction !== null || !name.trim()}>
                {pendingAction === "name" ? <Spinner data-icon="inline-start" /> : null}
                {nameDialog === "rename" ? "Rename" : "Create"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog
        open={archiveTarget !== null}
        onOpenChange={(open) => !open && !pendingAction && setArchiveTarget(null)}
      >
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Archive {archiveTarget?.name}?</DialogTitle>
            <DialogDescription>
              The workspace will leave the active list. It can be restored from this page later.
              Workspaces containing chats cannot be archived.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setArchiveTarget(null)}
              disabled={pendingAction !== null}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() => void confirmArchive()}
              disabled={pendingAction !== null}
            >
              {pendingAction === "archive" ? <Spinner data-icon="inline-start" /> : null}
              Archive
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function SkeletonRows() {
  return (
    <RowBlock aria-busy="true">
      <Skeleton className="h-8" />
      <Skeleton className="h-8" />
    </RowBlock>
  );
}

function MemberRows({
  members,
  isLoading,
  hasError,
  pendingAction,
  onRemove,
}: {
  members: WorkspaceMember[];
  isLoading: boolean;
  hasError: boolean;
  pendingAction: string | null;
  onRemove: (userId: string) => void;
}) {
  if (hasError) {
    return (
      <RowBlock>
        <p className="text-sm text-destructive">
          Members unavailable: this workspace can no longer be managed from your account.
        </p>
      </RowBlock>
    );
  }

  if (isLoading) {
    return <SkeletonRows />;
  }

  return members.map((member) => (
    <Row
      key={member.userId}
      leading={
        <Avatar size="sm">
          <AvatarFallback>{getInitials(member.name || member.email)}</AvatarFallback>
        </Avatar>
      }
      title={member.name || member.email}
      description={member.email}
      tag={member.role === "owner" ? "Owner" : "Member"}
    >
      {member.role === "member" ? (
        <Button
          variant="ghost"
          size="icon-sm"
          className="text-muted-foreground hover:text-destructive"
          disabled={pendingAction !== null}
          onClick={() => onRemove(member.userId)}
          aria-label={`Remove ${member.email}`}
        >
          {pendingAction === member.userId ? <Spinner /> : <XIcon />}
        </Button>
      ) : null}
    </Row>
  ));
}

function ArchivedRows({
  archived,
  isLoading,
  hasError,
  pendingAction,
  onRestore,
}: {
  archived: WorkspaceSummary[];
  isLoading: boolean;
  hasError: boolean;
  pendingAction: string | null;
  onRestore: (target: WorkspaceSummary) => void;
}) {
  if (hasError) {
    return (
      <RowBlock>
        <p className="text-sm text-destructive">
          Archived workspaces are unavailable. Try refreshing the page before restoring one.
        </p>
      </RowBlock>
    );
  }

  if (isLoading) {
    return <SkeletonRows />;
  }

  return archived.map((item) => (
    <Row
      key={item.id}
      leading={<WorkspaceIcon name={item.icon} className="size-4 shrink-0 text-muted-foreground" />}
      title={item.name}
    >
      <Button
        size="sm"
        variant="outline"
        disabled={pendingAction !== null}
        onClick={() => onRestore(item)}
      >
        {pendingAction === item.id ? (
          <Spinner data-icon="inline-start" />
        ) : (
          <RotateCcwIcon data-icon="inline-start" />
        )}
        Restore
      </Button>
    </Row>
  ));
}

function getInitials(value: string) {
  const initials = value
    .split(/[\s@._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join("");
  return initials || "?";
}
