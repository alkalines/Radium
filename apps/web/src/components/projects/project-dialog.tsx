import { type FormEvent, useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { MAX_DISPLAY_NAME_LENGTH } from "contracts/workspaces/names";
import { resolveTileColorName, type TileColorName } from "contracts/workspaces/appearance";
import { validChatWorkerDirectory } from "contracts/worker/chat-tools";
import { WORKER_HEARTBEAT_INTERVAL_MS } from "contracts/worker/presence";
import { toast } from "sonner";

import { TileAppearanceFields } from "@/components/harness/tile-appearance-fields";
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
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldTitle,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { useWorkspace } from "@/components/workspaces/workspace-provider";
import { setEncryptedName } from "@/lib/crypto/names";
import { useTRPC, useTRPCClient } from "@/lib/use-trpc";
import { ProjectGlyph, type ProjectSummary } from "./project-glyph";

/** `Select` value for no default Worker (Radix items need a non-empty value). */
const NO_DEFAULT_WORKER = "__none__";

/**
 * Create or edit a Project (`docs/Interface_Design.md`, Project): name, tile color and icon, and
 * for the workspace owner its Worker folders (one absolute directory per active Worker) and
 * default Worker (`projects.setWorkerFolders`). Without `project` it creates one in `workspaceId`
 * and reports the new id through `onCreated`. Also opened from the Run target picker's
 * `+ Add project`, so the props stay stable. The server re-checks every permission; failures are
 * toasts.
 */
export function ProjectDialog({
  open,
  onOpenChange,
  workspaceId,
  project,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaceId: string;
  /** The Project to edit; omit to create one. */
  project?: ProjectSummary;
  onCreated?: (project: string) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        {/* Mounted only while open, so every opening starts from the Project's saved values. */}
        <ProjectForm
          workspaceId={workspaceId}
          project={project}
          onDone={() => onOpenChange(false)}
          onCreated={onCreated}
        />
      </DialogContent>
    </Dialog>
  );
}

function ProjectForm({
  workspaceId,
  project,
  onDone,
  onCreated,
}: {
  workspaceId: string;
  project?: ProjectSummary;
  onDone: () => void;
  onCreated?: (project: string) => void;
}) {
  const formId = useId();
  const trpc = useTRPC();
  const client = useTRPCClient();
  const queryClient = useQueryClient();
  const { workspaces } = useWorkspace();
  // Folders name execution targets on Worker hosts, so only the owner sees and sets them.
  const isOwner = workspaces.some(
    (candidate) => candidate.id === workspaceId && candidate.role === "owner",
  );

  const [name, setName] = useState(project?.name ?? "");
  const [color, setColor] = useState<TileColorName | undefined>(
    project?.color ? resolveTileColorName(project.color) : undefined,
  );
  const [icon, setIcon] = useState(project?.icon);
  const [directories, setDirectories] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      (project?.folders ?? []).map((folder) => [folder.workerId, folder.directory]),
    ),
  );
  const [defaultWorkerId, setDefaultWorkerId] = useState(project?.defaultWorkerId ?? null);
  const [isSaving, setIsSaving] = useState(false);

  const createProject = useMutation(trpc.projects.create.mutationOptions());
  const setProjectColor = useMutation(trpc.projects.setColor.mutationOptions());
  const setWorkerFolders = useMutation(trpc.projects.setWorkerFolders.mutationOptions());
  const { data: workers } = useQuery(
    trpc.workers.list.queryOptions(
      { workspace: workspaceId },
      { enabled: isOwner, refetchInterval: WORKER_HEARTBEAT_INTERVAL_MS },
    ),
  );

  const trimmedName = name.trim();
  // Folders of revoked Workers can never run again, so saving drops them.
  const activeWorkers = workers?.filter((worker) => worker.status === "active") ?? [];
  const folders = activeWorkers.flatMap((worker) => {
    const directory = directories[worker.workerId]?.trim();
    return directory ? [{ workerId: worker.workerId, directory }] : [];
  });
  const invalidFolders = folders.filter((folder) => !validChatWorkerDirectory(folder.directory));
  const folderDefault = folders.some((folder) => folder.workerId === defaultWorkerId)
    ? defaultWorkerId
    : null;
  const savedFolders = project?.folders ?? [];
  const foldersChanged =
    folderDefault !== (project?.defaultWorkerId ?? null) ||
    folders.length !== savedFolders.length ||
    folders.some(
      (folder) =>
        !savedFolders.some(
          (saved) => saved.workerId === folder.workerId && saved.directory === folder.directory,
        ),
    );
  const savesFolders = isOwner && workers !== undefined && foldersChanged;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!trimmedName || isSaving || invalidFolders.length > 0) return;

    setIsSaving(true);
    try {
      if (project) {
        if (color && color !== project.color) {
          await setProjectColor.mutateAsync({ workspace: workspaceId, project: project.id, color });
        }
        if (trimmedName !== project.name || icon !== project.icon) {
          await setEncryptedName({
            client,
            table: "projects",
            target: project.id,
            workspace: workspaceId,
            current: project.sealedName,
            name: trimmedName === project.name ? undefined : trimmedName,
            icon,
          });
        }
        if (savesFolders) {
          await setWorkerFolders.mutateAsync({
            workspace: workspaceId,
            project: project.id,
            folders,
            defaultWorkerId: folderDefault,
          });
        }
        toast.success("Project saved.");
      } else {
        const created = await createProject.mutateAsync({ workspace: workspaceId, color });
        await setEncryptedName({
          client,
          table: "projects",
          target: created.id,
          workspace: workspaceId,
          current: null,
          name: trimmedName,
          icon,
        });
        if (savesFolders) {
          await setWorkerFolders.mutateAsync({
            workspace: workspaceId,
            project: created.id,
            folders,
            defaultWorkerId: folderDefault,
          });
        }
        toast.success("Project created.");
        onCreated?.(created.id);
      }
      onDone();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not save the project.");
    } finally {
      // The server announces these changes on the live feed too; this makes the list follow at once.
      void queryClient.invalidateQueries(trpc.projects.pathFilter());
      setIsSaving(false);
    }
  }

  return (
    <form onSubmit={(event) => void submit(event)} className="contents">
      <DialogHeader>
        <DialogTitle>{project ? "Edit project" : "New project"}</DialogTitle>
        <DialogDescription>A folder for related sessions in this workspace.</DialogDescription>
      </DialogHeader>

      <FieldGroup>
        <div className="flex h-10 items-center gap-2.5 rounded-xl bg-muted px-3 text-sm">
          <ProjectGlyph project={{ color: color ?? null, icon }} />
          {trimmedName ? (
            <span className="truncate">{trimmedName}</span>
          ) : (
            <span className="truncate text-muted-foreground">Untitled project</span>
          )}
        </div>

        <Field>
          <FieldLabel htmlFor={`${formId}-name`}>Name</FieldLabel>
          <Input
            id={`${formId}-name`}
            value={name}
            maxLength={MAX_DISPLAY_NAME_LENGTH}
            autoFocus
            autoComplete="off"
            required
            onChange={(event) => setName(event.target.value)}
          />
        </Field>

        <Field>
          <FieldTitle>Appearance</FieldTitle>
          <TileAppearanceFields
            color={color}
            icon={icon}
            disabled={isSaving}
            onColorChange={setColor}
            onIconChange={setIcon}
          />
        </Field>

        <p className="text-xs text-muted-foreground">Favicon icons are planned.</p>

        {isOwner ? (
          <>
            <Field>
              <FieldTitle>Worker folders</FieldTitle>
              <FieldDescription>
                The directory this Project's sessions use on each Worker. Without one, a Worker uses
                its temporary directory.
              </FieldDescription>
              {workers === undefined ? <Skeleton className="h-8" /> : null}
              {workers !== undefined && activeWorkers.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  No active Workers in this workspace.
                </p>
              ) : null}
              {activeWorkers.map((worker) => (
                <div key={worker.workerId} className="flex items-center gap-2">
                  <span className="w-32 shrink-0 truncate text-sm">{worker.name}</span>
                  <Input
                    aria-label={`Folder on ${worker.name}`}
                    className="font-mono"
                    placeholder="/path/to/project"
                    autoComplete="off"
                    value={directories[worker.workerId] ?? ""}
                    disabled={isSaving}
                    onChange={(event) =>
                      setDirectories((current) => ({
                        ...current,
                        [worker.workerId]: event.target.value,
                      }))
                    }
                  />
                </div>
              ))}
              {invalidFolders.length > 0 ? (
                <FieldError>Folders must be absolute paths on the Worker.</FieldError>
              ) : null}
            </Field>

            <Field>
              <FieldLabel htmlFor={`${formId}-default-worker`}>Default Worker</FieldLabel>
              <Select
                value={folderDefault ?? NO_DEFAULT_WORKER}
                disabled={isSaving || folders.length === 0}
                onValueChange={(value) =>
                  setDefaultWorkerId(value === NO_DEFAULT_WORKER ? null : value)
                }
              >
                <SelectTrigger id={`${formId}-default-worker`} className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NO_DEFAULT_WORKER}>None</SelectItem>
                  {activeWorkers
                    .filter((worker) =>
                      folders.some((folder) => folder.workerId === worker.workerId),
                    )
                    .map((worker) => (
                      <SelectItem key={worker.workerId} value={worker.workerId}>
                        {worker.name}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
              <FieldDescription>
                New sessions in this Project start on this Worker.
              </FieldDescription>
            </Field>
          </>
        ) : null}
      </FieldGroup>

      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="outline">
            Cancel
          </Button>
        </DialogClose>
        <Button type="submit" disabled={isSaving || !trimmedName || invalidFolders.length > 0}>
          {project ? "Save" : "Create"}
        </Button>
      </DialogFooter>
    </form>
  );
}
