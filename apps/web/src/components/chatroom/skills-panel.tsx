import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { BookOpenIcon, FolderIcon, MonitorIcon, Trash2Icon } from "lucide-react";
import { toast } from "sonner";
import { skillSettingsStatement, toBase64Url } from "radium-crypto";
import {
  skillMutationSchema,
  type SkillMutation,
  type SettingsSkillOperation,
} from "contracts/worker/tasks";
import { GroupList, Row, RowBlock } from "@/components/harness/group-list";
import { WorkspacePageHeader, ownerOnlyNotice } from "@/components/settings/workspace-page-header";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldGroup, FieldLabel, FieldSet, FieldLegend } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useWorkspace } from "@/components/workspaces/workspace-provider";
import { useDecryptedNames } from "@/lib/crypto/use-decrypted-names";
import { signAsUser } from "@/lib/crypto/workers";
import type { RouterOutputs } from "@/lib/trpc";
import { useTRPC } from "@/lib/use-trpc";

type Target = { workerId: string; name: string; directory: string };
type Catalog = RouterOutputs["skills"]["discover"];
type Change = { operation: SkillMutation; targets: Target[] };
const noProjects: RouterOutputs["projects"]["list"] = [];
const actions = {
  install_skill: "Install",
  trash_skill: "Move to trash",
  restore_skill: "Restore",
};

async function signPermission(
  workspaceId: string,
  target: Target,
  operation: SettingsSkillOperation,
) {
  const request = {
    v: 1 as const,
    workspaceId,
    workerId: target.workerId,
    directory: target.directory,
    requestId: crypto.randomUUID(),
    issuedAt: Date.now(),
    input: JSON.stringify(operation),
  };
  const { signature, signerKeyId } = await signAsUser(skillSettingsStatement(request));
  return { ...request, signerKeyId, signature: toBase64Url(signature) };
}

export function SkillsPanel() {
  const { workspaceId, workspace } = useWorkspace();
  if (!workspaceId || !workspace) return null;
  return (
    <WorkspaceSkills
      key={`${workspaceId}:${workspace.role}`}
      workspace={workspaceId}
      owner={workspace.role === "owner"}
    />
  );
}

function skillTargets(
  workers: RouterOutputs["workers"]["list"],
  location: string,
  folders: RouterOutputs["projects"]["list"][number]["folders"],
) {
  const targets: Target[] = [];
  for (const worker of workers) {
    if (worker.status !== "active") continue;
    const directory =
      location === "home"
        ? worker.tempDirectory
        : folders.find((folder) => folder.workerId === worker.workerId)?.directory;
    if (directory) targets.push({ workerId: worker.workerId, name: worker.name, directory });
  }
  return targets;
}

function WorkspaceSkills({ workspace, owner }: { workspace: string; owner: boolean }) {
  const trpc = useTRPC();
  const list = useQuery(trpc.skills.list.queryOptions({ workspace }));
  const workers = useQuery(trpc.workers.list.queryOptions({ workspace }, { enabled: owner }));
  const projects = useQuery(trpc.projects.list.queryOptions({ workspace }, { enabled: owner }));
  const names = useDecryptedNames(projects.data ?? noProjects, "projects", workspace);
  const toggle = useMutation(
    trpc.skills.setEnabled.mutationOptions({
      onSuccess: async () => {
        await list.refetch();
      },
      onError: () => toast.error("Could not update this skill."),
    }),
  );
  const [location, setLocation] = useState("home");
  const project = names.find((item) => item.id === location);
  const targets = skillTargets(workers.data ?? [], location, project?.folders ?? []);
  function control(name: string, scope: "user" | "project" | "system") {
    const disabled = list.data?.disabled.some((item) => item.scope === scope && item.name === name);
    return (
      <Switch
        aria-label={`Enable ${scope} skill ${name}`}
        checked={!disabled}
        disabled={!owner || toggle.isPending || !list.data}
        onCheckedChange={(enabled) => toggle.mutate({ workspace, name, scope, enabled })}
      />
    );
  }
  const disabled = list.data?.disabled.filter((item) => item.scope !== "system");
  return (
    <>
      <WorkspacePageHeader
        title="Skills"
        description={
          owner
            ? "Manage instructions agents can load by name. Switches affect this workspace across Workers."
            : ownerOnlyNotice
        }
      />
      <GroupList title="Built-in skills">
        {!list.data && (
          <RowBlock>{list.isError ? "Could not load skills." : "Loading skills…"}</RowBlock>
        )}
        {list.data?.system.map((skill) => (
          <Row
            key={skill.name}
            icon={BookOpenIcon}
            title={skill.name}
            description={skill.description}
            tag="System"
          >
            {control(skill.name, "system")}
          </Row>
        ))}
      </GroupList>
      {disabled?.length ? (
        <GroupList title="Disabled Worker skills">
          {disabled.map((item) => (
            <Row
              key={`${item.scope}:${item.name}`}
              icon={BookOpenIcon}
              title={item.name}
              tag={item.scope}
            >
              {control(item.name, item.scope)}
            </Row>
          ))}
        </GroupList>
      ) : null}
      {owner && (
        <>
          <GroupList
            title="Worker skills"
            description="Choose a scope before inspecting or installing skills."
          >
            <Row icon={FolderIcon} title="Scope">
              <Select value={location} onValueChange={setLocation}>
                <SelectTrigger aria-label="Skill scope" className="max-w-44">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="home">User</SelectItem>
                    {names.map((item) => (
                      <SelectItem key={item.id} value={item.id}>
                        Project: {item.name}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </Row>
            {workers.isError || projects.isError ? (
              <RowBlock>Could not load Workers or Projects.</RowBlock>
            ) : null}
            {!targets.length && (
              <RowBlock>
                {workers.isPending
                  ? "Loading Workers…"
                  : "No active Worker has a directory for this scope."}
              </RowBlock>
            )}
          </GroupList>
          {targets.length > 0 && (
            <WorkerSkills
              key={JSON.stringify([location, targets])}
              workspace={workspace}
              scope={project ? "project" : "user"}
              targets={targets}
              control={control}
            />
          )}
        </>
      )}
    </>
  );
}

function WorkerSkills({
  workspace,
  scope,
  targets,
  control,
}: {
  workspace: string;
  scope: "user" | "project";
  targets: Target[];
  control: (name: string, scope: "user" | "project") => React.ReactNode;
}) {
  const trpc = useTRPC();
  const [workerId, setWorker] = useState(targets[0]?.workerId);
  const [catalog, setCatalog] = useState<Catalog>();
  const [change, setChange] = useState<Change>();
  const [install, setInstall] = useState(false);
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<RouterOutputs["skills"]["applyChanges"]>([]);
  const discover = useMutation(trpc.skills.discover.mutationOptions());
  const applyChanges = useMutation(trpc.skills.applyChanges.mutationOptions());
  const target = targets.find((item) => item.workerId === workerId);
  if (!target) return null;
  async function inspect(worker: Target) {
    setBusy(true);
    setCatalog(undefined);
    try {
      const permission = await signPermission(workspace, worker, {
        tool: "discover_skills",
        scope,
      });
      setCatalog(await discover.mutateAsync({ workspace, permission }));
    } catch {
      toast.error("Could not inspect skills. Check your keys and Worker connection.");
    } finally {
      setBusy(false);
    }
  }
  async function approve(request: Change) {
    setBusy(true);
    setResults([]);
    try {
      const permissions = await Promise.all(
        request.targets.map((worker) => signPermission(workspace, worker, request.operation)),
      );
      setResults(await applyChanges.mutateAsync({ workspace, permissions }));
      setChange(undefined);
      if (target && request.targets.some((item) => item.workerId === target.workerId))
        await inspect(target);
    } catch {
      toast.error("Could not confirm the result. Inspect the Worker before trying again.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <GroupList
        title={scope === "user" ? "User skills" : "Project skills"}
        action={
          <Button variant="outline" size="sm" disabled={busy} onClick={() => setInstall(true)}>
            Install
          </Button>
        }
      >
        <Row
          icon={MonitorIcon}
          title="Worker"
          description={
            scope === "project" ? (
              <span className="font-mono">{target.directory}</span>
            ) : (
              "Worker account home"
            )
          }
        >
          <Select
            value={workerId}
            disabled={busy}
            onValueChange={(id) => {
              setWorker(id);
              setCatalog(undefined);
            }}
          >
            <SelectTrigger className="max-w-32" aria-label="Worker">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {targets.map((item) => (
                  <SelectItem key={item.workerId} value={item.workerId}>
                    {item.name}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => inspect(target)}>
            {catalog ? "Refresh" : "Inspect"}
          </Button>
        </Row>
        {busy && <RowBlock>Waiting for Worker…</RowBlock>}
        {catalog && !catalog.skills.length && <RowBlock>No skills found.</RowBlock>}
        {catalog?.skills.map(({ name, description, sourceId }) => (
          <Row
            key={`${sourceId}:${name}`}
            icon={BookOpenIcon}
            title={name}
            tag={scope}
            description={description}
          >
            {control(name, scope)}
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`Trash ${name}`}
              disabled={busy}
              onClick={() =>
                setChange({
                  targets: [target],
                  operation: { tool: "trash_skill", scope, name, sourceId },
                })
              }
            >
              <Trash2Icon />
            </Button>
          </Row>
        ))}
      </GroupList>
      {catalog?.trash.length ? (
        <GroupList title="Trash">
          {catalog.trash.map((item) => (
            <Row
              key={`${item.sourceId}:${item.name}:${item.trashedAt}`}
              icon={Trash2Icon}
              title={item.name}
              description={new Date(item.trashedAt).toLocaleString()}
              tag={scope}
            >
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  setChange({ targets: [target], operation: { tool: "restore_skill", ...item } })
                }
              >
                Restore
              </Button>
            </Row>
          ))}
        </GroupList>
      ) : null}
      {results.length > 0 && (
        <GroupList title="Worker results">
          {results.map((result) => (
            <Row
              key={result.workerId}
              icon={MonitorIcon}
              title={targets.find((item) => item.workerId === result.workerId)?.name}
              description={
                "code" in result ? result.code : `Completed ${result.names?.join(", ") ?? ""}`
              }
            />
          ))}
        </GroupList>
      )}
      {install && (
        <InstallDialog
          scope={scope}
          targets={targets}
          initial={target.workerId}
          close={() => setInstall(false)}
          review={(request) => {
            setInstall(false);
            setChange(request);
          }}
        />
      )}
      {change && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !busy) setChange(undefined);
          }}
        >
          <DialogContent className="max-h-[85dvh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>
                {actions[change.operation.tool]} {change.operation.name ?? "all skills"}?
              </DialogTitle>
              <DialogDescription className="break-all">
                {change.operation.tool === "install_skill"
                  ? change.operation.source
                  : `${change.operation.sourceId}/skills/${change.operation.name}`}
              </DialogDescription>
            </DialogHeader>
            {change.targets.map((item) => (
              <p key={item.workerId} className="break-all text-sm">
                {item.name} ·{" "}
                {scope === "user" ? (
                  "Worker account home"
                ) : (
                  <span className="font-mono">{item.directory}</span>
                )}
              </p>
            ))}
            <DialogFooter>
              <Button variant="outline" disabled={busy} onClick={() => setChange(undefined)}>
                Cancel
              </Button>
              <Button disabled={busy} onClick={() => approve(change)}>
                Approve
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}

function InstallDialog({
  scope,
  targets,
  initial,
  close,
  review,
}: {
  scope: "user" | "project";
  targets: Target[];
  initial: string;
  close: () => void;
  review: (request: Change) => void;
}) {
  const [source, setSource] = useState("");
  const [name, setName] = useState("");
  const [selected, setSelected] = useState([initial]);
  const operation = skillMutationSchema.safeParse({
    tool: "install_skill",
    scope,
    source: source.trim(),
    name: name.trim() || undefined,
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent className="max-h-[85dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Install {scope} skills</DialogTitle>
          <DialogDescription>
            Use a repository URL or owner/repository. Leave the name empty to install all skills.
          </DialogDescription>
        </DialogHeader>
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="source">Source</FieldLabel>
            <Input
              id="source"
              placeholder="owner/repository"
              value={source}
              onChange={(event) => setSource(event.target.value)}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="skill">Skill name (optional)</FieldLabel>
            <Input id="skill" value={name} onChange={(event) => setName(event.target.value)} />
          </Field>
          <FieldSet>
            <FieldLegend>Workers</FieldLegend>
            {targets.map((item) => (
              <Field key={item.workerId} orientation="horizontal">
                <Checkbox
                  id={item.workerId}
                  checked={selected.includes(item.workerId)}
                  onCheckedChange={(checked) =>
                    setSelected((current) =>
                      checked
                        ? [...current, item.workerId]
                        : current.filter((id) => id !== item.workerId),
                    )
                  }
                />
                <FieldLabel htmlFor={item.workerId} className="break-all">
                  {item.name}
                  {scope === "project" && <span className="font-mono">{item.directory}</span>}
                </FieldLabel>
              </Field>
            ))}
          </FieldSet>
        </FieldGroup>
        <DialogFooter>
          <Button variant="outline" onClick={close}>
            Cancel
          </Button>
          <Button
            disabled={!operation.success || !selected.length}
            onClick={() => {
              if (operation.success)
                review({
                  operation: operation.data,
                  targets: targets.filter((item) => selected.includes(item.workerId)),
                });
            }}
          >
            Review
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
