import { useState } from "react";

import type { LocalAiEngine } from "contracts/local-ai/profiles";
import type { LocalAiEngineReport } from "contracts/local-ai/contract";
import { AgentStatus } from "@/components/agentic/agent-status";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { showCardNotification } from "@/components/notifications/notification-toast";
import { useKeyStatus } from "@/lib/crypto/use-key-status";
import { KeysLockedError } from "@/lib/crypto/key-manager";
import type { QueueLocalAiCommand } from "./local-ai-pull-dialog";
import {
  engineDisplayName,
  engineStatus,
  installHintFor,
  installMayNeedSudo,
  unavailableReasonLabel,
} from "./local-ai-preflight";

/**
 * Explicit install for one engine on one Worker: pulls what needs no privilege (a user-space
 * Ollama binary, Docker images) and runs privileged steps with the owner's sudo password — the
 * one typed here for this install only, or the one stored on that Worker (Settings → Workers)
 * when none is typed. A typed password rides inside the same sealed, owner-signed command as
 * every local-AI command — the server stores only opaque bytes until the Worker claims and
 * erases them — and it is cleared from this form as soon as the command is queued. Leaving it
 * empty with nothing stored installs everything unprivileged and reports the rest as
 * instructions.
 */
export function LocalAiInstallDialog({
  workerId,
  workerName,
  engine,
  runMode,
  modelId,
  installLabel,
  engineReport,
  storedSudoPassword,
  onSaveRunMode,
  queueCommand,
  onOpenChange,
}: {
  workerId: string;
  workerName: string;
  engine: LocalAiEngine;
  /** Saved binary-or-Docker run mode (Ollama/Hipfire): Docker installs may need sudo. */
  runMode?: "binary" | "docker";
  /** Custom-image declaration to pull for; absent pulls every declared image. */
  modelId?: string;
  /** Declaration label for a per-declaration install title. */
  installLabel?: string;
  /** The backend's latest reported facts, shown before anything queues. */
  engineReport?: LocalAiEngineReport;
  /** The Worker reports a sudo password stored on it: installs use that instead of asking. */
  storedSudoPassword?: boolean;
  /**
   * Persist a changed run-mode choice as the engine's saved defaults before installing, so
   * later loads/uninstalls follow the same mode. Resolves an error message or `null`.
   */
  onSaveRunMode?: (mode: "binary" | "docker") => Promise<string | null>;
  queueCommand: QueueLocalAiCommand;
  onOpenChange: (open: boolean) => void;
}) {
  const [password, setPassword] = useState("");
  const asksRunMode = engine === "ollama" || engine === "hipfire";
  const [selectedMode, setSelectedMode] = useState<"binary" | "docker">(runMode ?? "binary");
  const [pending, setPending] = useState(false);
  const keyStatus = useKeyStatus();
  const keysLocked = keyStatus.state === "locked" || keyStatus.state === "no-keys";
  // Offer the password only where a privileged step can actually run; collecting one for a
  // user-space or instructions-only install would never be used.
  const mayNeedSudo =
    engineReport === undefined ||
    installMayNeedSudo(engine, engineReport.reason, asksRunMode ? selectedMode : runMode);
  const hint = engineReport
    ? installHintFor(
        engineReport.engine,
        engineReport.available,
        engineReport.reason,
        storedSudoPassword ?? false,
      )
    : null;
  let modeDescription =
    "Pulls the official engine image on that Worker; models live in the container's volume (or your configured store root).";
  if (selectedMode === "binary") {
    modeDescription =
      engine === "ollama"
        ? "Installs the user-space Ollama binary on that Worker — no sudo needed."
        : "Hipfire's own installer stays yours to run on that machine; Install then reports the exact steps.";
  }

  async function install() {
    if (pending) return;
    setPending(true);
    // Whitespace-only counts as none; a real password passes through untrimmed.
    const secret = password.trim() === "" ? "" : password;
    try {
      // A changed run-mode choice becomes the saved default first, so later loads and
      // uninstalls follow the mode this install set up; a refusal to save stops the install.
      if (asksRunMode && selectedMode !== (runMode ?? "binary") && onSaveRunMode) {
        const saveError = await onSaveRunMode(selectedMode);
        if (saveError !== null) {
          showCardNotification({
            title: "Could not save the run mode",
            body: saveError,
            tone: "error",
          });
          return;
        }
      }
      // Clear the form field immediately; the sealed payload below is the only copy from here on.
      setPassword("");
      const queued = await queueCommand(
        workerId,
        {
          kind: "install",
          engine,
          ...(asksRunMode ? { runMode: selectedMode } : {}),
          ...(modelId !== undefined ? { modelId } : {}),
          ...(secret !== "" ? { sudoPassword: secret } : {}),
        },
        { engine },
      );
      if (queued) {
        onOpenChange(false);
      }
    } catch (error) {
      let body = "Could not queue the install.";
      if (error instanceof KeysLockedError) {
        body = "Unlock your keys to queue commands on this Worker.";
      } else if (error instanceof Error) {
        body = error.message;
      }
      showCardNotification({ title: "Could not queue the install", body, tone: "error" });
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Install {installLabel ?? engineDisplayName(engine)}</DialogTitle>
          <DialogDescription>
            On {workerName}: downloads the engine binary or runtime image — never model weights.
            Steps that need sudo run with the password entered here (once only), with this Worker's
            stored sudo password when one is set (Settings → Workers), or not at all — the listed
            steps above are then yours to run on that machine.
          </DialogDescription>
        </DialogHeader>
        {engineReport ? (
          <div className="flex flex-col gap-1">
            <span className="flex items-center gap-2">
              <AgentStatus
                state={engineStatus(engineReport.available).state}
                label={
                  engineReport.available ? "Available" : unavailableReasonLabel(engineReport.reason)
                }
              />
              {engineReport.version ? (
                <span className="font-mono text-[13px] text-muted-foreground">
                  {engineReport.version}
                </span>
              ) : null}
            </span>
            {hint ? <span className="text-xs text-muted-foreground">{hint}</span> : null}
          </div>
        ) : null}
        {asksRunMode ? (
          <Field>
            <FieldLabel htmlFor="local-ai-install-run-mode">Run mode</FieldLabel>
            <Select
              value={selectedMode}
              onValueChange={(value) => setSelectedMode(value as "binary" | "docker")}
            >
              <SelectTrigger id="local-ai-install-run-mode" disabled={pending}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="binary">Host binary</SelectItem>
                <SelectItem value="docker">Docker</SelectItem>
              </SelectContent>
            </Select>
            <FieldDescription>{modeDescription}</FieldDescription>
          </Field>
        ) : null}
        {mayNeedSudo && storedSudoPassword ? (
          <p className="text-sm text-muted-foreground">
            This Worker has a sudo password stored on it (Settings → Workers), so Local AI uses that
            for any privileged steps here — no password is needed in this pop-up.
          </p>
        ) : mayNeedSudo ? (
          <Field>
            <FieldLabel htmlFor="local-ai-install-sudo">Sudo password (optional)</FieldLabel>
            <Input
              id="local-ai-install-sudo"
              type="password"
              autoComplete="off"
              placeholder="Leave empty for unprivileged steps only"
              value={password}
              disabled={pending}
              onChange={(event) => setPassword(event.target.value)}
            />
            <FieldDescription>
              Sent sealed to this Worker with this one install command, used only for its privileged
              steps, then gone — never stored, logged, or reused by a later install. Without one,
              Radium does everything it can without sudo and leaves you the exact remaining steps.
            </FieldDescription>
          </Field>
        ) : (
          <p className="text-sm text-muted-foreground">
            No password needed here — this install runs without privilege (or is set up by hand from
            the steps above), so Radium never asks for one.
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={pending} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button disabled={pending || keysLocked} onClick={() => void install()}>
            Install
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
