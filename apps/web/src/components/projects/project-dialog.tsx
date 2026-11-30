import { type FormEvent, useId, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { MAX_DISPLAY_NAME_LENGTH } from "contracts/workspaces/names";
import { resolveTileColorName, type TileColorName } from "contracts/workspaces/appearance";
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
import { Field, FieldGroup, FieldLabel, FieldTitle } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { setEncryptedName } from "@/lib/crypto/names";
import { useTRPC, useTRPCClient } from "@/lib/use-trpc";
import { ProjectGlyph, type ProjectSummary } from "./project-glyph";

/**
 * Create or edit a Project (`docs/Interface_Design.md`, Project): name, tile color and icon.
 * Without `project` it creates one in `workspaceId` and reports the new id through `onCreated`.
 * Also opened from the Run target picker's `+ Add project`, so the props stay stable. The server
 * re-checks every permission; failures are toasts.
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

  const [name, setName] = useState(project?.name ?? "");
  const [color, setColor] = useState<TileColorName | undefined>(
    project?.color ? resolveTileColorName(project.color) : undefined,
  );
  const [icon, setIcon] = useState(project?.icon);
  const [isSaving, setIsSaving] = useState(false);

  const createProject = useMutation(trpc.projects.create.mutationOptions());
  const setProjectColor = useMutation(trpc.projects.setColor.mutationOptions());

  const trimmedName = name.trim();

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!trimmedName || isSaving) return;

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
      </FieldGroup>

      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="outline">
            Cancel
          </Button>
        </DialogClose>
        <Button type="submit" disabled={isSaving || !trimmedName}>
          {project ? "Save" : "Create"}
        </Button>
      </DialogFooter>
    </form>
  );
}
