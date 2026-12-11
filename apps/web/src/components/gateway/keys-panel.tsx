import { useState, type FormEvent } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { CheckIcon, CopyIcon, KeySquareIcon, PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { toast } from "sonner";
import { WORKER_HEARTBEAT_INTERVAL_MS } from "contracts/worker/presence";

import { GroupList, Row, RowBlock } from "@/components/harness/group-list";
import { WorkspacePageHeader } from "@/components/settings/workspace-page-header";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useWorkspace } from "@/components/workspaces/workspace-provider";
import type { RouterOutputs } from "@/lib/trpc";
import { useTRPC } from "@/lib/use-trpc";
import { useGatewayRefresh } from "./use-gateway-refresh";

type KeyRow = RouterOutputs["gateway"]["keys"]["list"][number];

function keyError(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

export function KeysPanel() {
  const { workspaceId } = useWorkspace();
  const trpc = useTRPC();
  const { data: keys } = useQuery(
    trpc.gateway.keys.list.queryOptions(
      { workspace: workspaceId ?? "" },
      { enabled: workspaceId !== undefined },
    ),
  );
  // Worker keys carry their Worker's name in the tag; both lists are owner-only.
  const { data: workers } = useQuery(
    trpc.workers.list.queryOptions(
      { workspace: workspaceId ?? "" },
      { enabled: workspaceId !== undefined, refetchInterval: WORKER_HEARTBEAT_INTERVAL_MS },
    ),
  );
  const workerNames = new Map(workers?.map((worker) => [worker.workerId, worker.name]));
  const setKeyTelemetry = useMutation(
    trpc.gateway.keys.setTelemetry.mutationOptions(useGatewayRefresh()),
  );

  const [createOpen, setCreateOpen] = useState(false);
  const [renaming, setRenaming] = useState<KeyRow | null>(null);
  const [deleting, setDeleting] = useState<KeyRow | null>(null);
  const [savingTelemetry, setSavingTelemetry] = useState<string | null>(null);

  async function changeTelemetry(key: KeyRow, enabled: boolean) {
    if (!workspaceId || key.workerId !== null || savingTelemetry) return;
    setSavingTelemetry(key.id);
    try {
      await setKeyTelemetry.mutateAsync({
        workspace: workspaceId,
        key: key.id,
        telemetry: enabled ? "workspace" : "off",
      });
    } catch (error) {
      toast.error(keyError(error, "Failed to update key telemetry."));
    } finally {
      setSavingTelemetry(null);
    }
  }

  return (
    <>
      <WorkspacePageHeader
        title="API keys"
        description="Issue and manage keys for calling models through the Radium Gateway."
        action={
          <Button onClick={() => setCreateOpen(true)} disabled={!workspaceId}>
            <PlusIcon data-icon="inline-start" />
            Create key
          </Button>
        }
      />

      {!workspaceId && (
        <Alert>
          <AlertTitle>No workspace selected</AlertTitle>
          <AlertDescription>Select or create a workspace before issuing keys.</AlertDescription>
        </Alert>
      )}

      {workspaceId && keys === undefined ? (
        <GroupList title="Keys">
          {[0, 1].map((placeholder) => (
            <RowBlock key={placeholder}>
              <Skeleton className="h-6" />
            </RowBlock>
          ))}
        </GroupList>
      ) : workspaceId && keys && keys.length === 0 ? (
        <Empty className="border border-dashed">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <KeySquareIcon />
            </EmptyMedia>
            <EmptyTitle>No keys yet</EmptyTitle>
            <EmptyDescription>Create a key to start calling the gateway API.</EmptyDescription>
          </EmptyHeader>
          <Button onClick={() => setCreateOpen(true)}>
            <PlusIcon data-icon="inline-start" />
            Create key
          </Button>
        </Empty>
      ) : workspaceId && keys ? (
        <GroupList title="Keys">
          {keys.map((key) => (
            <Row
              key={key.id}
              icon={KeySquareIcon}
              title={key.name}
              tag={keyTag(key, workerNames)}
              description={<span className="font-mono text-xs">{key.preview ?? "rad-sk-…"}</span>}
            >
              <KeyTelemetrySwitch
                keyRow={key}
                disabled={savingTelemetry !== null}
                onChange={(enabled) => void changeTelemetry(key, enabled)}
              />
              <Button
                variant="ghost"
                size="icon-xs"
                className="text-muted-foreground"
                onClick={() => setRenaming(key)}
                aria-label={`Rename ${key.name}`}
              >
                <PencilIcon />
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                className="text-muted-foreground hover:text-destructive"
                onClick={() => setDeleting(key)}
                aria-label={`Revoke ${key.name}`}
              >
                <Trash2Icon />
              </Button>
            </Row>
          ))}
        </GroupList>
      ) : null}

      <CreateKeyDialog open={createOpen} onOpenChange={setCreateOpen} workspaceId={workspaceId} />
      <RenameKeyDialog
        key={renaming?.id}
        target={renaming}
        workspaceId={workspaceId}
        onOpenChange={(open) => !open && setRenaming(null)}
      />
      <RevokeKeyDialog
        target={deleting}
        workspaceId={workspaceId}
        onOpenChange={(open) => !open && setDeleting(null)}
      />
    </>
  );
}

/** `Workspace`, or `Worker · <name>` for a Worker's key (just `Worker` when the names match). */
function keyTag(key: KeyRow, workerNames: Map<string, string>): string {
  if (key.workerId === null) return "Workspace";
  const name = workerNames.get(key.workerId);
  if (name === undefined || name === key.name) return "Worker";
  return `Worker · ${name}`;
}

/** On follows the workspace telemetry settings; a Worker key's switch lives on its Worker. */
function KeyTelemetrySwitch({
  keyRow,
  disabled,
  onChange,
}: {
  keyRow: KeyRow;
  disabled: boolean;
  onChange: (enabled: boolean) => void;
}) {
  const isWorkerKey = keyRow.workerId !== null;
  const enabled = keyRow.telemetry === "workspace";
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span tabIndex={isWorkerKey ? 0 : -1} className="mr-2 flex items-center gap-2">
          <span className="text-xs text-muted-foreground">Telemetry</span>
          <Switch
            checked={enabled}
            disabled={disabled || isWorkerKey}
            onCheckedChange={onChange}
            aria-label={`Telemetry for ${keyRow.name}`}
          />
        </span>
      </TooltipTrigger>
      <TooltipContent>
        {isWorkerKey
          ? "Set on the Worker"
          : enabled
            ? "Follows the workspace telemetry settings"
            : "Requests with this key are not captured"}
      </TooltipContent>
    </Tooltip>
  );
}

function CreateKeyDialog({
  open,
  onOpenChange,
  workspaceId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaceId: string | undefined;
}) {
  const trpc = useTRPC();
  const createKey = useMutation(trpc.gateway.keys.create.mutationOptions(useGatewayRefresh()));
  const [name, setName] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [created, setCreated] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  function reset() {
    setName("");
    setCreated(null);
    setCopied(false);
  }

  async function submit() {
    if (!workspaceId || !name.trim()) return;
    setSubmitting(true);
    try {
      const result = await createKey.mutateAsync({
        workspace: workspaceId,
        name: name.trim(),
      });
      setCreated(result.key);
    } catch (error) {
      toast.error(keyError(error, "Failed to create key."));
    } finally {
      setSubmitting(false);
    }
  }

  async function copy() {
    if (!created) return;
    await navigator.clipboard.writeText(created);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next) reset();
      }}
    >
      <DialogContent className="sm:max-w-md">
        {created ? (
          <>
            <DialogHeader>
              <DialogTitle>Key created</DialogTitle>
              <DialogDescription>
                Copy it now — this is the only time the full key is shown.
              </DialogDescription>
            </DialogHeader>
            <InputGroup>
              <InputGroupInput readOnly value={created} className="font-mono" />
              <InputGroupAddon align="inline-end">
                <InputGroupButton onClick={copy} aria-label="Copy key">
                  {copied ? <CheckIcon /> : <CopyIcon />}
                </InputGroupButton>
              </InputGroupAddon>
            </InputGroup>
            <DialogFooter>
              <Button onClick={() => onOpenChange(false)}>Done</Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>Create API key</DialogTitle>
              <DialogDescription>
                Name your key for identifying gateway requests from this workspace.
              </DialogDescription>
            </DialogHeader>
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="key-name">Name</FieldLabel>
                <Input
                  id="key-name"
                  placeholder="Production"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              </Field>
            </FieldGroup>
            <DialogFooter>
              <Button variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>
                Cancel
              </Button>
              <Button onClick={submit} disabled={submitting || !name.trim() || !workspaceId}>
                {submitting && <Spinner data-icon="inline-start" />}
                Create key
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** Rename an active key; the name only labels it in lists and usage. */
function RenameKeyDialog({
  target,
  workspaceId,
  onOpenChange,
}: {
  target: KeyRow | null;
  workspaceId: string | undefined;
  onOpenChange: (open: boolean) => void;
}) {
  const trpc = useTRPC();
  const renameKey = useMutation(trpc.gateway.keys.rename.mutationOptions(useGatewayRefresh()));
  const [name, setName] = useState(target?.name ?? "");
  const trimmed = name.trim();
  const canSave = trimmed !== "" && trimmed !== target?.name && !renameKey.isPending;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!target || !workspaceId || !canSave) return;
    try {
      await renameKey.mutateAsync({ workspace: workspaceId, key: target.id, name: trimmed });
      toast.success(`Renamed to ${trimmed}.`);
      onOpenChange(false);
    } catch (error) {
      toast.error(keyError(error, "Failed to rename key."));
    }
  }

  return (
    <Dialog open={target !== null} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={submit} className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>Rename {target?.name}</DialogTitle>
            <DialogDescription>The key itself stays the same.</DialogDescription>
          </DialogHeader>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="rename-key-name">Name</FieldLabel>
              <Input
                id="rename-key-name"
                autoFocus
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </Field>
          </FieldGroup>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={renameKey.isPending}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={!canSave}>
              {renameKey.isPending && <Spinner data-icon="inline-start" />}
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function RevokeKeyDialog({
  target,
  workspaceId,
  onOpenChange,
}: {
  target: KeyRow | null;
  workspaceId: string | undefined;
  onOpenChange: (open: boolean) => void;
}) {
  const trpc = useTRPC();
  const revokeKey = useMutation(trpc.gateway.keys.revoke.mutationOptions(useGatewayRefresh()));
  const [submitting, setSubmitting] = useState(false);

  async function confirm() {
    if (!target || !workspaceId) return;
    setSubmitting(true);
    try {
      await revokeKey.mutateAsync({ workspace: workspaceId, key: target.id });
      toast.success(`Revoked ${target.name}.`);
      onOpenChange(false);
    } catch (error) {
      toast.error(keyError(error, "Failed to revoke key."));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={target !== null} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Revoke {target?.name}?</DialogTitle>
          <DialogDescription>
            Requests using this key will immediately stop working. This cannot be undone.
            {target?.workerId
              ? " The Worker's Gateway agents stop until the owner issues a new key."
              : null}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="sm:justify-between">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>
            Cancel
          </Button>
          <Button variant="destructive" onClick={confirm} disabled={submitting}>
            {submitting && <Spinner data-icon="inline-start" />}
            Revoke key
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
