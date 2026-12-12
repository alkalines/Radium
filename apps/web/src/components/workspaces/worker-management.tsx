import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  CheckIcon,
  CopyIcon,
  MoreHorizontalIcon,
  PlusIcon,
  ServerIcon,
  Trash2Icon,
} from "lucide-react";
import { toast } from "sonner";

import { AgentStatus } from "@/components/agentic/agent-status";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { GroupList, Row, RowBlock } from "@/components/harness/group-list";
import { ownerOnlyNotice, WorkspacePageHeader } from "@/components/settings/workspace-page-header";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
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
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { EncryptionNotice } from "@/components/auth/encryption-notice";
import { useKeyStatus } from "@/lib/crypto/use-key-status";
import {
  createWorkerPairingCode,
  createWorkerReenrollmentCode,
  createWorkerSetupCode,
  WorkerNotPairedError,
  workerPairingStates,
  type WorkerPairingState,
} from "@/lib/crypto/workers";
import type { LocalAiCommandPayload } from "contracts/local-ai/contract";
import { WORKER_HEARTBEAT_INTERVAL_MS } from "contracts/worker/presence";

import { signLocalAiCommand } from "@/components/chatroom/local-ai-crypto";
import { KeysLockedError } from "@/lib/crypto/key-manager";
import type { RouterOutputs } from "@/lib/trpc";
import { useTRPC } from "@/lib/use-trpc";
import { WorkerMachineMetricsDialog } from "./worker-metrics-dialog";
import { useWorkspace } from "./workspace-provider";

type WorkerList = RouterOutputs["workers"]["list"];

/** A secret setup, re-enrollment or pairing code; it never leaves this dialog's state. */
type EnrollmentCode = {
  kind: "setup" | "pair" | "reenroll";
  code: string;
  enrollmentId?: string;
  expiresAt: number;
  workspace: string;
};

function actionMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

const pairingLabels: Record<WorkerPairingState, string> = {
  paired: "Paired",
  unpaired: "Not paired",
  failed: "Pairing failed",
};
const pairingRunStates: Record<WorkerPairingState, "succeeded" | "idle" | "failed"> = {
  paired: "succeeded",
  unpaired: "idle",
  failed: "failed",
};
/**
 * Settings → Workers: the owner enrolls Workers with a setup code (keyed workspaces only: the
 * code carries a pairing secret sealed to the owner's keys), pairs enrolled ones again, revokes
 * them, and manages their Gateway access. Members see an owner-only notice.
 */
export function WorkerManagement() {
  const { workspace, workspaceId } = useWorkspace();
  const isOwner = workspace?.role === "owner";
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const ownerInput = { workspace: workspaceId ?? "" };
  const isOwnerWorkspace = isOwner && workspaceId !== undefined;
  const { data, error } = useQuery(
    trpc.workers.list.queryOptions(ownerInput, {
      enabled: isOwnerWorkspace,
      refetchInterval: WORKER_HEARTBEAT_INTERVAL_MS,
    }),
  );
  const { data: keyState } = useQuery(
    trpc.e2ee.workspaceKeyState.queryOptions(ownerInput, { enabled: isOwnerWorkspace }),
  );
  const keyed = Boolean(keyState?.keyEpoch);
  const keyStatus = useKeyStatus();
  const unlocked = keyStatus.state === "unlocked";
  const { data: workerKeys } = useQuery(
    trpc.e2ee.workerKeys.queryOptions(ownerInput, { enabled: isOwnerWorkspace && keyed }),
  );
  const [pairing, setPairing] = useState<Map<string, WorkerPairingState> | null>(null);
  // The live feed announces every change too; refreshing here makes the page follow at once.
  const refresh = { onSettled: () => queryClient.invalidateQueries(trpc.workers.pathFilter()) };
  const revokeWorker = useMutation(trpc.workers.revoke.mutationOptions(refresh));
  const revokeEnrollment = useMutation(trpc.workers.revokeEnrollment.mutationOptions());
  const setGatewayAccess = useMutation(trpc.workers.setGatewayAccess.mutationOptions(refresh));
  const setGatewayTelemetry = useMutation(
    trpc.workers.setGatewayTelemetry.mutationOptions(refresh),
  );
  const queueSudoCommand = useMutation(
    trpc.workers.localAi.queue.mutationOptions({
      onSettled: () => void queryClient.invalidateQueries(trpc.workers.localAi.pathFilter()),
    }),
  );
  const { data: localAiState } = useQuery(
    trpc.workers.localAi.state.queryOptions(ownerInput, { enabled: isOwnerWorkspace }),
  );

  const [name, setName] = useState("");
  const [dialogOpen, setDialogOpen] = useState(false);
  const [enrollmentCode, setEnrollmentCode] = useState<EnrollmentCode | null>(null);
  const [expired, setExpired] = useState(false);
  const [copied, setCopied] = useState(false);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<WorkerList[number] | null>(null);
  /** Worker whose machine-metrics dialog is open (`…` menu), unmounted when closed. */
  const [metricsWorker, setMetricsWorker] = useState<WorkerList[number] | null>(null);
  /** Worker whose stored-sudo-password dialog is open; the password never leaves this state. */
  const [sudoTarget, setSudoTarget] = useState<WorkerList[number] | null>(null);
  const [sudoPassword, setSudoPassword] = useState("");
  /** Worker whose stored sudo password removal is being confirmed. */
  const [sudoClearTarget, setSudoClearTarget] = useState<WorkerList[number] | null>(null);
  const workspaceIdRef = useRef(workspaceId);

  // Async handlers consult this ref before changing setup codes and workspace-scoped dialogs.
  workspaceIdRef.current = workspaceId;

  useEffect(() => {
    setEnrollmentCode(null);
    setDialogOpen(false);
    setExpired(false);
    setCopied(false);
    setName("");
    setRevokeTarget(null);
    setPendingAction(null);
    setMetricsWorker(null);
    setSudoTarget(null);
    setSudoPassword("");
    setSudoClearTarget(null);
  }, [workspaceId]);

  // Pairing state needs the unlocked owner key (pairing secrets are sealed to it).
  useEffect(() => {
    setPairing(null);
    if (!workspaceId || !keyed || !unlocked || !workerKeys || !data) return;
    let active = true;
    workerPairingStates(workspaceId).then(
      (states) => {
        if (active) setPairing(states);
      },
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [workspaceId, keyed, unlocked, workerKeys, data]);

  useEffect(() => {
    if (!enrollmentCode) return;
    const timeout = window.setTimeout(
      () => {
        setEnrollmentCode((current) => (current?.code === enrollmentCode.code ? null : current));
        // An expired pairing or re-enrollment code has no form to fall back to.
        if (enrollmentCode.kind !== "setup") setDialogOpen(false);
        else setExpired(true);
        setCopied(false);
      },
      Math.max(0, enrollmentCode.expiresAt - Date.now()),
    );
    return () => window.clearTimeout(timeout);
  }, [enrollmentCode]);

  const workers = data ?? [];
  // Stored/not-stored per Worker comes from its last local-AI report (presence only).
  const sudoStoredByWorker = new Map<string, boolean>();
  for (const row of localAiState ?? []) {
    if (row.report?.sudoCredentialStored !== undefined) {
      sudoStoredByWorker.set(row.workerId, row.report.sudoCredentialStored);
    }
  }

  function clearEnrollment() {
    setEnrollmentCode(null);
    setExpired(false);
    setCopied(false);
    setName("");
  }

  function handleDialogOpenChange(open: boolean) {
    if (pendingAction !== null) return;
    setDialogOpen(open);
    if (!open) clearEnrollment();
  }

  async function issueEnrollment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmedName = name.trim();
    if (!workspaceId || !isOwner || !trimmedName || pendingAction) return;

    const workspaceAtStart = workspaceId;
    setPendingAction("create-enrollment");
    try {
      const result = await createWorkerSetupCode(workspaceAtStart, trimmedName);
      if (workspaceIdRef.current !== workspaceAtStart) return;
      setEnrollmentCode({ ...result, kind: "setup", workspace: workspaceAtStart });
      setExpired(false);
      toast.success("Worker setup code created.");
    } catch (actionError) {
      toast.error(actionMessage(actionError, "Could not create a Worker setup code."));
    } finally {
      setPendingAction(null);
    }
  }

  async function issuePairingCode(worker: WorkerList[number]) {
    if (!workspaceId || !isOwner || pendingAction) return;
    const workspaceAtStart = workspaceId;
    clearEnrollment();
    setDialogOpen(true);
    setPendingAction(`pair:${worker.workerId}`);
    try {
      const result = await createWorkerPairingCode(workspaceAtStart, worker.workerId);
      if (workspaceIdRef.current !== workspaceAtStart) return;
      setEnrollmentCode({ ...result, kind: "pair", workspace: workspaceAtStart });
    } catch (actionError) {
      setDialogOpen(false);
      toast.error(actionMessage(actionError, "Could not create a pairing code."));
    } finally {
      setPendingAction(null);
    }
  }

  async function issueReenrollmentCode(worker: WorkerList[number]) {
    if (!workspaceId || !isOwner || pendingAction) return;
    const workspaceAtStart = workspaceId;
    clearEnrollment();
    setDialogOpen(true);
    setPendingAction(`reenroll:${worker.workerId}`);
    try {
      const result = await createWorkerReenrollmentCode(workspaceAtStart, worker.workerId);
      if (workspaceIdRef.current !== workspaceAtStart) return;
      setEnrollmentCode({ ...result, kind: "reenroll", workspace: workspaceAtStart });
    } catch (actionError) {
      setDialogOpen(false);
      toast.error(actionMessage(actionError, "Could not create a re-enrollment code."));
    } finally {
      setPendingAction(null);
    }
  }

  async function copyEnrollmentCode() {
    if (!enrollmentCode || enrollmentCode.workspace !== workspaceId) return;
    if (Date.now() >= enrollmentCode.expiresAt) {
      setEnrollmentCode(null);
      setExpired(true);
      setCopied(false);
      return;
    }
    try {
      await navigator.clipboard.writeText(enrollmentCode.code);
      setCopied(true);
      toast.success("Setup code copied.");
    } catch {
      toast.error("Could not copy the setup code. Select and copy it manually.");
    }
  }

  async function revokeSetupCode() {
    if (!workspaceId || !enrollmentCode?.enrollmentId || pendingAction) return;
    const workspaceAtStart = workspaceId;
    const enrollmentId = enrollmentCode.enrollmentId;
    setPendingAction("revoke-enrollment");
    try {
      await revokeEnrollment.mutateAsync({ workspace: workspaceAtStart, enrollmentId });
      if (workspaceIdRef.current === workspaceAtStart) {
        clearEnrollment();
        setDialogOpen(false);
      }
      toast.success("Worker setup code revoked.");
    } catch (actionError) {
      toast.error(actionMessage(actionError, "Could not revoke the Worker setup code."));
    } finally {
      setPendingAction(null);
    }
  }

  async function confirmRevokeWorker() {
    if (!workspaceId || !revokeTarget || pendingAction) return;
    const workspaceAtStart = workspaceId;
    const workerId = revokeTarget.workerId;
    setPendingAction(`revoke-worker:${workerId}`);
    try {
      await revokeWorker.mutateAsync({ workspace: workspaceAtStart, workerId });
      if (workspaceIdRef.current === workspaceAtStart) setRevokeTarget(null);
      toast.success("Worker identity revoked.");
    } catch (actionError) {
      toast.error(actionMessage(actionError, "Could not revoke the Worker identity."));
    } finally {
      setPendingAction(null);
    }
  }

  /**
   * Seals and queues one sudo-credential command for a Worker: the password rides inside the
   * same owner-signed sealed payload as every local-AI command, so the server only ever holds
   * opaque bytes and the Worker stores the value in its own credential storage.
   */
  async function queueSudo(
    worker: WorkerList[number],
    command: LocalAiCommandPayload,
  ): Promise<boolean> {
    if (!workspaceId || !isOwner) return false;
    try {
      const signed = await signLocalAiCommand({ workspaceId, workerId: worker.workerId, command });
      await queueSudoCommand.mutateAsync({
        workspace: workspaceId,
        workerId: worker.workerId,
        kind: command.kind,
        signed,
      });
      return true;
    } catch (error) {
      if (error instanceof KeysLockedError) {
        toast.error("Unlock your keys to change this Worker's sudo password.");
      } else if (error instanceof WorkerNotPairedError) {
        toast.error(`Pair ${worker.name} first: its commands must be sealed to its verified keys.`);
      } else {
        toast.error(actionMessage(error, "Could not queue the sudo password change."));
      }
      return false;
    }
  }

  async function storeSudoPassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!sudoTarget || pendingAction || sudoPassword.trim() === "") return;
    const worker = sudoTarget;
    const secret = sudoPassword;
    setSudoPassword("");
    setPendingAction(`sudo-set:${worker.workerId}`);
    try {
      if (await queueSudo(worker, { kind: "set-sudo-credential", sudoPassword: secret })) {
        toast.success(
          `Sudo password stored on ${worker.name}. Local AI uses it from now on; the Workers page shows it as stored once the Worker reports.`,
        );
        setSudoTarget(null);
      }
    } finally {
      setPendingAction(null);
    }
  }

  async function confirmClearSudo() {
    if (!sudoClearTarget || pendingAction) return;
    const worker = sudoClearTarget;
    setPendingAction(`sudo-clear:${worker.workerId}`);
    try {
      if (await queueSudo(worker, { kind: "clear-sudo-credential" })) {
        toast.success(`Stored sudo password removed from ${worker.name}.`);
        setSudoClearTarget(null);
      }
    } finally {
      setPendingAction(null);
    }
  }

  async function updateGateway(workerId: string, update: (workspace: string) => Promise<void>) {
    if (!workspaceId || pendingAction) return;
    setPendingAction(`gateway:${workerId}`);
    try {
      await update(workspaceId);
    } catch (actionError) {
      toast.error(actionMessage(actionError, "Could not update Gateway access."));
    } finally {
      setPendingAction(null);
    }
  }

  function openEnrollmentDialog() {
    clearEnrollment();
    setDialogOpen(true);
  }

  const visibleEnrollmentCode =
    enrollmentCode !== null &&
    enrollmentCode.workspace === workspaceId &&
    enrollmentCode.expiresAt > Date.now()
      ? enrollmentCode
      : null;
  let codeTitle = "Worker setup code";
  let codeLabel = "Setup code";
  let codeCommand = "bun run --cwd packages/worker setup";
  if (visibleEnrollmentCode?.kind === "pair") {
    codeTitle = "Worker pairing code";
    codeLabel = "Pairing code";
    codeCommand = "bun run --cwd packages/worker pair";
  } else if (visibleEnrollmentCode?.kind === "reenroll") {
    codeTitle = "Worker re-enrollment code";
    codeLabel = "Re-enrollment code";
  }
  const pendingReenroll = pendingAction?.startsWith("reenroll:") ?? false;

  // The server refuses enrollments without workspace keys: the code must carry a pairing secret.
  const isKeyless = keyState !== undefined && !keyed;
  let addWorkerDescription = "Name the Worker to generate its setup code.";
  if (isKeyless) {
    addWorkerDescription =
      "Set up workspace keys before adding a Worker: its setup code carries a pairing secret sealed to your keys.";
  } else if (!unlocked) {
    addWorkerDescription =
      "Unlock to create a setup code. It carries a pairing secret sealed to your keys, so the Worker's keys can be verified.";
  } else if (expired) {
    addWorkerDescription = "The setup code expired. Generate another to continue.";
  }

  const headerAction = isOwner ? (
    <Button
      variant="outline"
      size="sm"
      onClick={openEnrollmentDialog}
      disabled={!workspaceId || pendingAction !== null}
    >
      <PlusIcon data-icon="inline-start" />
      Add Worker
    </Button>
  ) : undefined;

  return (
    <>
      <WorkspacePageHeader
        title="Workers"
        description={
          isOwner ? "Machines that run files, folders, and commands for agents." : ownerOnlyNotice
        }
        action={headerAction}
      />

      <GroupList title="Enrolled">
        <WorkerRows
          canManage={Boolean(workspace) && isOwner}
          hasError={Boolean(error)}
          isLoading={data === undefined}
          workers={workers}
          workspaceId={workspaceId}
          disabled={pendingAction !== null}
          pairing={pairing}
          canPair={keyed && unlocked}
          onPair={(worker) => void issuePairingCode(worker)}
          onReenroll={(worker) => void issueReenrollmentCode(worker)}
          onRevoke={setRevokeTarget}
          onShowMetrics={setMetricsWorker}
          sudoStoredByWorker={sudoStoredByWorker}
          onSetSudo={(worker) => {
            setSudoPassword("");
            setSudoTarget(worker);
          }}
          onClearSudo={setSudoClearTarget}
          onGatewayAccess={(worker, enabled) =>
            void updateGateway(worker.workerId, (workspace) =>
              setGatewayAccess.mutateAsync({ workspace, workerId: worker.workerId, enabled }),
            )
          }
          onGatewayTelemetry={(worker, enabled) =>
            void updateGateway(worker.workerId, (workspace) =>
              setGatewayTelemetry.mutateAsync({
                workspace,
                workerId: worker.workerId,
                telemetry: enabled ? "workspace" : "off",
              }),
            )
          }
        />
      </GroupList>
      {metricsWorker && isOwnerWorkspace && workspaceId ? (
        <WorkerMachineMetricsDialog
          workspaceId={workspaceId}
          worker={metricsWorker}
          onClose={() => setMetricsWorker(null)}
        />
      ) : null}
      {isOwner ? (
        <p className="px-4 text-sm text-muted-foreground">
          Configure ACP agents and check their availability on each machine in the{" "}
          <Link
            to="/chatroom/$section"
            params={{ section: "acp" }}
            className="text-foreground underline underline-offset-4"
          >
            ACP settings
          </Link>
          . Manage local AI engines and models in the{" "}
          <Link
            to="/chatroom/$section"
            params={{ section: "local-ai" }}
            className="text-foreground underline underline-offset-4"
          >
            Local AI settings
          </Link>
          .
        </p>
      ) : null}

      <Dialog open={dialogOpen} onOpenChange={handleDialogOpenChange}>
        <DialogContent className="sm:max-w-md">
          {visibleEnrollmentCode ? (
            <>
              <DialogHeader>
                <DialogTitle>{codeTitle}</DialogTitle>
                <DialogDescription>
                  Keep this code private. It expires {formatExpiry(visibleEnrollmentCode.expiresAt)}
                  .
                </DialogDescription>
              </DialogHeader>
              <FieldGroup>
                <Field>
                  <FieldLabel htmlFor="worker-setup-code">{codeLabel}</FieldLabel>
                  <Textarea
                    id="worker-setup-code"
                    readOnly
                    rows={4}
                    className="max-h-40"
                    value={visibleEnrollmentCode.code}
                  />
                  <FieldDescription>
                    Run <code>{codeCommand}</code> on the machine and paste this code into the
                    prompt.
                  </FieldDescription>
                </Field>
              </FieldGroup>
              <DialogFooter className="flex-col-reverse sm:flex-row sm:justify-between">
                {visibleEnrollmentCode.enrollmentId ? (
                  <Button
                    type="button"
                    variant="ghost"
                    className="text-muted-foreground hover:text-destructive"
                    disabled={pendingAction !== null}
                    onClick={() => void revokeSetupCode()}
                  >
                    {pendingAction === "revoke-enrollment" ? (
                      <Spinner data-icon="inline-start" />
                    ) : (
                      <Trash2Icon data-icon="inline-start" />
                    )}
                    Revoke code
                  </Button>
                ) : (
                  <span />
                )}
                <div className="flex flex-col-reverse gap-2 sm:flex-row">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => handleDialogOpenChange(false)}
                    disabled={pendingAction !== null}
                  >
                    Close
                  </Button>
                  <Button
                    type="button"
                    onClick={() => void copyEnrollmentCode()}
                    disabled={pendingAction !== null}
                  >
                    {copied ? (
                      <CheckIcon data-icon="inline-start" />
                    ) : (
                      <CopyIcon data-icon="inline-start" />
                    )}
                    {copied ? "Copied" : "Copy code"}
                  </Button>
                </div>
              </DialogFooter>
            </>
          ) : pendingAction?.startsWith("pair:") || pendingReenroll ? (
            <DialogHeader>
              <DialogTitle>
                {pendingReenroll ? "Worker re-enrollment code" : "Worker pairing code"}
              </DialogTitle>
              <DialogDescription className="flex items-center gap-2">
                <Spinner />
                {pendingReenroll
                  ? "Creating the re-enrollment code…"
                  : "Creating the pairing code…"}
              </DialogDescription>
            </DialogHeader>
          ) : (
            <form onSubmit={issueEnrollment}>
              <DialogHeader>
                <DialogTitle>Add Worker</DialogTitle>
                <DialogDescription>{addWorkerDescription}</DialogDescription>
              </DialogHeader>
              {isKeyless ? (
                <p className="pt-4 text-sm text-muted-foreground">
                  Set them up in{" "}
                  <Link
                    to="/settings/workspace"
                    className="text-foreground underline underline-offset-4"
                  >
                    Workspace settings
                  </Link>
                  .
                </p>
              ) : null}
              {keyed && !unlocked ? (
                <div className="pt-4">
                  <EncryptionNotice />
                </div>
              ) : null}
              <FieldGroup className="py-4">
                <Field>
                  <FieldLabel htmlFor="worker-enrollment-name">Worker name</FieldLabel>
                  <Input
                    id="worker-enrollment-name"
                    autoFocus
                    autoComplete="off"
                    maxLength={80}
                    placeholder="Build machine"
                    value={name}
                    disabled={pendingAction !== null}
                    onChange={(event) => setName(event.target.value)}
                  />
                </Field>
              </FieldGroup>
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => handleDialogOpenChange(false)}
                  disabled={pendingAction !== null}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  disabled={pendingAction !== null || !name.trim() || !keyed || !unlocked}
                >
                  {pendingAction === "create-enrollment" ? (
                    <Spinner data-icon="inline-start" />
                  ) : (
                    <PlusIcon data-icon="inline-start" />
                  )}
                  Create setup code
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      <Dialog
        open={sudoTarget !== null}
        onOpenChange={(open) => {
          if (pendingAction !== null) return;
          if (!open) {
            setSudoTarget(null);
            setSudoPassword("");
          }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <form onSubmit={storeSudoPassword}>
            <DialogHeader>
              <DialogTitle>Store sudo password on {sudoTarget?.name ?? "this Worker"}</DialogTitle>
              <DialogDescription>
                The password of the account that runs the Worker on that machine. It is sealed to
                the Worker and stored only there — the server never holds it. Local AI uses it for
                privileged installs and Docker access on that machine; chat tools never see it.
                Storing again replaces the previous password.
              </DialogDescription>
            </DialogHeader>
            <FieldGroup className="py-4">
              <Field>
                <FieldLabel htmlFor="worker-sudo-password">Sudo password</FieldLabel>
                <Input
                  id="worker-sudo-password"
                  type="password"
                  autoComplete="off"
                  value={sudoPassword}
                  disabled={pendingAction !== null}
                  onChange={(event) => setSudoPassword(event.target.value)}
                />
                <FieldDescription>
                  Kept on that machine until you replace or remove it here — for example after the
                  machine password changes.
                </FieldDescription>
              </Field>
            </FieldGroup>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={pendingAction !== null}
                onClick={() => {
                  setSudoTarget(null);
                  setSudoPassword("");
                }}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={pendingAction !== null || sudoPassword.trim() === ""}>
                {pendingAction?.startsWith("sudo-set:") ? (
                  <Spinner data-icon="inline-start" />
                ) : null}
                Store password
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={revokeTarget !== null}
        onOpenChange={(open) => {
          if (pendingAction !== null) return;
          if (!open) setRevokeTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Revoke {revokeTarget?.name ?? "this Worker"}?</AlertDialogTitle>
            <AlertDialogDescription>
              This Worker will no longer be authorized to access the workspace.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setRevokeTarget(null)}
              disabled={pendingAction !== null}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={() => void confirmRevokeWorker()}
              disabled={pendingAction !== null}
            >
              {pendingAction?.startsWith("revoke-worker:") ? (
                <Spinner data-icon="inline-start" />
              ) : (
                <Trash2Icon data-icon="inline-start" />
              )}
              Revoke worker
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={sudoClearTarget !== null}
        onOpenChange={(open) => {
          if (pendingAction !== null) return;
          if (!open) setSudoClearTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Remove stored sudo password on {sudoClearTarget?.name ?? "this Worker"}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              Local AI will ask for a one-time password again — or leave the steps as instructions —
              the next time it needs sudo on this machine.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setSudoClearTarget(null)}
              disabled={pendingAction !== null}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={() => void confirmClearSudo()}
              disabled={pendingAction !== null}
            >
              {pendingAction?.startsWith("sudo-clear:") ? (
                <Spinner data-icon="inline-start" />
              ) : (
                <Trash2Icon data-icon="inline-start" />
              )}
              Remove password
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function WorkerRows({
  canManage,
  hasError,
  isLoading,
  workers,
  workspaceId,
  disabled,
  pairing,
  canPair,
  onPair,
  onReenroll,
  onRevoke,
  onShowMetrics,
  sudoStoredByWorker,
  onSetSudo,
  onClearSudo,
  onGatewayAccess,
  onGatewayTelemetry,
}: {
  canManage: boolean;
  hasError: boolean;
  isLoading: boolean;
  workers: WorkerList;
  workspaceId: string | undefined;
  disabled: boolean;
  /** Per-Worker pairing state, `null` until known (locked or loading). */
  pairing: Map<string, WorkerPairingState> | null;
  canPair: boolean;
  onPair: (worker: WorkerList[number]) => void;
  onReenroll: (worker: WorkerList[number]) => void;
  onRevoke: (worker: WorkerList[number]) => void;
  onShowMetrics: (worker: WorkerList[number]) => void;
  /** Last reported stored-sudo-password presence per Worker (absent = not reported yet). */
  sudoStoredByWorker: Map<string, boolean>;
  onSetSudo: (worker: WorkerList[number]) => void;
  onClearSudo: (worker: WorkerList[number]) => void;
  onGatewayAccess: (worker: WorkerList[number], enabled: boolean) => void;
  onGatewayTelemetry: (worker: WorkerList[number], enabled: boolean) => void;
}) {
  if (!canManage) {
    return (
      <RowBlock className="text-sm text-muted-foreground">
        Only the workspace owner can manage Workers.
      </RowBlock>
    );
  }

  if (hasError) {
    return (
      <RowBlock className="text-sm text-destructive">
        Could not load Workers. Try refreshing the page.
      </RowBlock>
    );
  }

  if (isLoading) {
    return (
      <RowBlock>
        <Skeleton className="h-8" />
        <Skeleton className="h-8" />
      </RowBlock>
    );
  }

  if (workers.length === 0) {
    return (
      <RowBlock>
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <ServerIcon />
            </EmptyMedia>
            <EmptyTitle>No Workers</EmptyTitle>
            <EmptyDescription>
              Add a Worker to connect a machine to this workspace.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      </RowBlock>
    );
  }

  return workers.map((worker) => (
    <WorkerRow
      key={worker.workerId}
      worker={worker}
      workspaceId={workspaceId}
      disabled={disabled}
      pairing={pairing?.get(worker.workerId) ?? null}
      onPair={canPair ? () => onPair(worker) : undefined}
      onReenroll={canPair ? () => onReenroll(worker) : undefined}
      onRevoke={() => onRevoke(worker)}
      onShowMetrics={() => onShowMetrics(worker)}
      sudoStored={sudoStoredByWorker.get(worker.workerId)}
      onSetSudo={() => onSetSudo(worker)}
      onClearSudo={() => onClearSudo(worker)}
      onGatewayAccess={(enabled) => onGatewayAccess(worker, enabled)}
      onGatewayTelemetry={(enabled) => onGatewayTelemetry(worker, enabled)}
    />
  ));
}

/** What the sudo-password row explains, from the Worker's last report (presence only). */
function sudoPasswordDescription(stored: boolean | undefined): string {
  if (stored === true) {
    return "Stored on this machine. Local AI uses it for privileged installs and Docker access.";
  }
  if (stored === false) {
    return "Not stored. Local AI asks for a one-time password or leaves instructions when it needs sudo.";
  }
  return "Not reported yet. Store a password and Local AI will report it as stored.";
}

const gatewayAccessLabels: Record<WorkerList[number]["gateway"]["access"], string> = {
  off: "Lets the Worker's Gateway agents call models with a key the Worker creates.",
  pending: "Waiting for the Worker",
  active: "Active. Issue a new key if this Worker's key was revoked under API keys.",
};

/**
 * What the pairing row explains. `canPair` is offered only while unlocked, so its absence means
 * the owner key is locked and the state cannot be checked yet.
 */
function workerPairingDescription(pairing: WorkerPairingState | null, canPair: boolean): string {
  if (pairing === "paired") {
    return "Verified with a pairing code; it accepts only signed commands.";
  }
  if (pairing === "unpaired") {
    return "Pair this Worker to run agents and tools in this workspace.";
  }
  if (pairing === "failed") {
    return "Its published keys did not match the pairing code. Pair it again with a new code.";
  }
  return canPair
    ? "Checking this Worker's encryption keys…"
    : "Unlock to check this Worker's encryption keys.";
}

/**
 * One Worker identity: name, id, authorization status, and owner actions in a `…` menu. An
 * authorized Worker also shows its end-to-end encryption pairing, its Gateway access and, while
 * on, its Gateway telemetry.
 */
function WorkerRow({
  worker,
  workspaceId,
  disabled,
  pairing,
  onPair,
  onReenroll,
  onRevoke,
  onShowMetrics,
  sudoStored,
  onSetSudo,
  onClearSudo,
  onGatewayAccess,
  onGatewayTelemetry,
}: {
  worker: WorkerList[number];
  workspaceId: string | undefined;
  disabled: boolean;
  /** `null`: unknown until unlocked and checked. */
  pairing: WorkerPairingState | null;
  /** Present when the owner can create a pairing code now (keyed workspace, unlocked). */
  onPair: (() => void) | undefined;
  /** Present like `onPair`: a re-enrollment code carries a pairing secret sealed to the owner. */
  onReenroll: (() => void) | undefined;
  onRevoke: () => void;
  /** Opens this Worker's machine-metrics dialog (owner reads only). */
  onShowMetrics: () => void;
  /** Last reported stored sudo password presence; `undefined` until the Worker reports. */
  sudoStored?: boolean;
  /** Opens the store/replace sudo password dialog for this Worker. */
  onSetSudo?: () => void;
  /** Asks to remove this Worker's stored sudo password. */
  onClearSudo?: () => void;
  onGatewayAccess: (enabled: boolean) => void;
  onGatewayTelemetry: (enabled: boolean) => void;
}) {
  const isActive = worker.status === "active";
  const { access, telemetry } = worker.gateway;
  const pairingDescription = workerPairingDescription(pairing, onPair !== undefined);
  let sudoActions: ReactNode = null;
  if (sudoStored) {
    sudoActions = (
      <>
        <Button size="xs" variant="outline" disabled={disabled} onClick={onClearSudo}>
          Remove
        </Button>
        <Button size="xs" variant="outline" disabled={disabled} onClick={onSetSudo}>
          Replace…
        </Button>
      </>
    );
  } else if (onSetSudo) {
    sudoActions = (
      <Button size="xs" variant="outline" disabled={disabled} onClick={onSetSudo}>
        Set…
      </Button>
    );
  }

  return (
    <>
      <Row
        icon={ServerIcon}
        title={worker.name}
        description={<span className="font-mono text-[13px]">{worker.workerId}</span>}
      >
        <AgentStatus
          state={isActive ? "succeeded" : "idle"}
          label={isActive ? "Authorized" : "Revoked"}
          title="Identity authorization status"
        />
        {isActive ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                disabled={disabled}
                aria-label={`${worker.name} actions`}
              >
                <MoreHorizontalIcon />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuGroup>
                <DropdownMenuItem onSelect={onShowMetrics}>Machine metrics</DropdownMenuItem>
                {onPair ? <DropdownMenuItem onSelect={onPair}>Pair</DropdownMenuItem> : null}
                {onReenroll ? (
                  <DropdownMenuItem onSelect={onReenroll}>Re-enroll</DropdownMenuItem>
                ) : null}
                <DropdownMenuItem variant="destructive" onSelect={onRevoke}>
                  Revoke
                </DropdownMenuItem>
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </Row>
      {isActive ? (
        <Row
          className="pl-7"
          title="End-to-end encryption"
          description={
            <span className={pairing === "failed" ? "text-destructive" : undefined}>
              {pairingDescription}
            </span>
          }
        >
          {pairing ? (
            <AgentStatus
              state={pairingRunStates[pairing]}
              label={pairingLabels[pairing]}
              title="End-to-end encryption pairing"
            />
          ) : null}
          {onPair && pairing !== "paired" ? (
            <Button size="xs" variant="outline" disabled={disabled} onClick={onPair}>
              Pair
            </Button>
          ) : null}
        </Row>
      ) : null}
      {isActive ? (
        <Row className="pl-7" title="Gateway access" description={gatewayAccessLabels[access]}>
          {access === "active" && workspaceId ? (
            <IssueGatewayKeyButton
              workspace={workspaceId}
              workerId={worker.workerId}
              disabled={disabled}
            />
          ) : null}
          <Switch
            checked={access !== "off"}
            disabled={disabled}
            onCheckedChange={onGatewayAccess}
            aria-label={`Gateway access for ${worker.name}`}
          />
        </Row>
      ) : null}
      {isActive && access !== "off" ? (
        <Row
          className="pl-7"
          title="Gateway telemetry"
          description={
            telemetry === "workspace"
              ? "Follows the workspace telemetry settings."
              : "Requests with this Worker's key are not captured."
          }
        >
          <Switch
            checked={telemetry === "workspace"}
            disabled={disabled}
            onCheckedChange={onGatewayTelemetry}
            aria-label={`Gateway telemetry for ${worker.name}`}
          />
        </Row>
      ) : null}
      {isActive ? (
        <Row
          className="pl-7"
          title="Sudo password"
          description={sudoPasswordDescription(sudoStored)}
        >
          {sudoActions}
        </Row>
      ) : null}
    </>
  );
}

/**
 * Replaces a Worker's Gateway key (for example one revoked under API keys): the Worker creates the
 * new one when it next connects.
 */
export function IssueGatewayKeyButton({
  workspace,
  workerId,
  disabled,
}: {
  workspace: string;
  workerId: string;
  disabled?: boolean;
}) {
  const trpc = useTRPC();
  const issueGatewayKey = useMutation(trpc.workers.issueGatewayKey.mutationOptions());

  async function issue() {
    try {
      await issueGatewayKey.mutateAsync({ workspace, workerId });
      toast.success("New Gateway key requested. The Worker creates it when it is online.");
    } catch (actionError) {
      toast.error(actionMessage(actionError, "Could not issue a new Gateway key."));
    }
  }

  const busy = issueGatewayKey.isPending;

  return (
    <Button size="xs" variant="outline" disabled={disabled || busy} onClick={() => void issue()}>
      {busy ? <Spinner data-icon="inline-start" /> : null}
      Issue new key
    </Button>
  );
}

function formatExpiry(expiresAt: number) {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(expiresAt));
}
