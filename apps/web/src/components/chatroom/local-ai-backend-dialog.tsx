import { DownloadIcon } from "lucide-react";

import type { LocalAiEngineReport } from "contracts/local-ai/contract";
import type { CustomImageDeclaration, LocalAiTuningProfile } from "contracts/local-ai/profiles";
import { AgentStatus } from "@/components/agentic/agent-status";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  endpointIsLoopback,
  engineDisplayName,
  engineStatus,
  formatBytes,
  installHintFor,
  unavailableReasonLabel,
} from "./local-ai-preflight";
import { LocalAiModelConfig } from "./local-ai-model-config";

/**
 * Per-backend Default loads pop-up: the backend's reported facts (availability in words,
 * version, store, endpoint) stated above the engine-defaults form, saved through the same
 * validated profile path as any inline edit. Install stays its own pop-up; when this row
 * can be installed, the button here hands over to it without losing the facts.
 */
export function LocalAiBackendDialog({
  workerName,
  titleLabel,
  engineReport,
  defaultsProfile,
  defaultsDeclaration,
  disabled,
  showInstall,
  onSaveDefaults,
  onInstall,
  onOpenChange,
}: {
  workerName: string;
  /** Declaration label for a per-declaration configure title. */
  titleLabel?: string;
  engineReport: LocalAiEngineReport;
  defaultsProfile?: LocalAiTuningProfile;
  defaultsDeclaration?: CustomImageDeclaration;
  disabled?: boolean;
  showInstall: boolean;
  onSaveDefaults: (profile: LocalAiTuningProfile) => Promise<string | null>;
  onInstall: () => void;
  onOpenChange: (open: boolean) => void;
}) {
  const status = engineStatus(engineReport.available);
  const hint = installHintFor(engineReport.engine, engineReport.available, engineReport.reason);
  const nonLoopback =
    engineReport.endpoint !== undefined && !endpointIsLoopback(engineReport.endpoint.url);
  const facts = [
    engineReport.version,
    engineReport.storeBytes !== undefined
      ? `${formatBytes(engineReport.storeBytes)} used`
      : undefined,
    engineReport.available ? undefined : unavailableReasonLabel(engineReport.reason),
  ].filter(Boolean);

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            Default loads for {titleLabel ?? engineDisplayName(engineReport.engine)}
          </DialogTitle>
          <DialogDescription>
            Defaults for future loads and pulls on {workerName}.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1">
          <span className="flex items-center gap-2">
            <AgentStatus state={status.state} label={status.label} />
            {facts.length > 0 ? (
              <span
                className="truncate font-mono text-[13px] text-muted-foreground tabular-nums"
                title={facts.join(" · ")}
              >
                {facts.join(" · ")}
              </span>
            ) : null}
          </span>
          {engineReport.storeRoot ? (
            <span className="text-xs break-all text-muted-foreground">
              Store root{" "}
              <span className="font-mono text-[13px]" title={engineReport.storeRoot}>
                {engineReport.storeRoot}
              </span>
            </span>
          ) : null}
          {engineReport.endpoint ? (
            <span className="text-xs break-all text-muted-foreground">
              Endpoint{" "}
              <span className="font-mono text-[13px]" title={engineReport.endpoint.url}>
                {engineReport.endpoint.url}
              </span>
              {nonLoopback ? " · non-loopback bind (owner opt-in)" : ""}
            </span>
          ) : null}
          {hint ? <span className="text-xs text-muted-foreground">{hint}</span> : null}
          {showInstall ? (
            <div>
              <Button variant="outline" size="sm" disabled={disabled} onClick={onInstall}>
                <DownloadIcon data-icon="inline-start" />
                Install…
              </Button>
            </div>
          ) : null}
        </div>
        <LocalAiModelConfig
          scope="engine"
          engine={engineReport.engine}
          workerName={workerName}
          initialProfile={defaultsProfile}
          declaration={defaultsDeclaration}
          disabled={disabled}
          submitLabel="Save default loads"
          onSave={onSaveDefaults}
          onSaved={() => onOpenChange(false)}
        />
      </DialogContent>
    </Dialog>
  );
}
