import {
  CpuIcon,
  DownloadIcon,
  MoreHorizontalIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
  TriangleAlertIcon,
} from "lucide-react";

import { cn } from "@/lib/utils";
import { AgentStatus } from "@/components/agentic/agent-status";
import { Row, RowBlock } from "@/components/harness/group-list";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  endpointIsLoopback,
  installHintFor,
  showInstallFor,
  showUninstallFor,
  type BackendListEntry,
} from "./local-ai-preflight";
import { LocalAiMeter } from "./local-ai-meter";

/**
 * One backend in the Backends list: a single quiet status, compact facts, and one overflow
 * menu holding Configure…, Install… (where installable), and Uninstall… (where the backend
 * can remove its own install). The entry carries the row's own title/status/facts — for a
 * custom-image declaration that is the declaration (label, image, model state), not the
 * shared engine. Models never nest here; this row is only about the backend itself (plus its
 * resident-budget meter where a budget is saved).
 */
export function LocalAiBackendRow({
  entry,
  actionsDisabled,
  defaultsProfile,
  onInstall,
  onConfigure,
  onUninstall,
}: {
  entry: BackendListEntry;
  actionsDisabled: boolean;
  defaultsProfile?: { residentBudget?: { maxModels: number } };
  onInstall: () => void;
  onConfigure: () => void;
  onUninstall?: () => void;
}) {
  const engineReport = entry.engineReport;
  const status = entry.status;
  const name = entry.title;
  const loadedCount = entry.loadedCount;
  const nonLoopback =
    engineReport.endpoint !== undefined && !endpointIsLoopback(engineReport.endpoint.url);
  const hint = installHintFor(engineReport.engine, engineReport.available, engineReport.reason);
  const line = entry.detail;
  const showSecondary = line || nonLoopback || hint;

  return (
    <>
      <Row
        icon={CpuIcon}
        title={name}
        description={
          showSecondary ? (
            <span className="flex min-w-0 flex-col gap-0.5">
              {line ? (
                <span className="truncate font-mono text-[13px] tabular-nums" title={line}>
                  {line}
                </span>
              ) : null}
              {nonLoopback ? (
                <span className="text-xs">Non-loopback bind (owner opt-in)</span>
              ) : null}
              {hint && !engineReport.available ? (
                <span className="text-xs text-muted-foreground">{hint}</span>
              ) : null}
            </span>
          ) : undefined
        }
      >
        <AgentStatus state={status.state} label={status.label} />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              disabled={actionsDisabled}
              aria-label={`Actions for ${name}`}
            >
              <MoreHorizontalIcon />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={onConfigure}>
              <SlidersHorizontalIcon />
              Configure…
            </DropdownMenuItem>
            {showInstallFor(engineReport) ? (
              <DropdownMenuItem onSelect={onInstall}>
                <DownloadIcon />
                Install…
              </DropdownMenuItem>
            ) : null}
            {onUninstall && showUninstallFor(engineReport) ? (
              <DropdownMenuItem variant="destructive" onSelect={onUninstall}>
                <Trash2Icon />
                Uninstall…
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </Row>
      {defaultsProfile?.residentBudget ? (
        <RowBlock className="flex flex-col gap-1.5 pl-7">
          <div className="flex min-w-0 items-baseline justify-between gap-3">
            <span className="truncate text-xs text-muted-foreground">Resident models</span>
            <span
              className={cn(
                "shrink-0 text-xs tabular-nums",
                loadedCount >= defaultsProfile.residentBudget.maxModels && "text-signal-awaiting",
              )}
            >
              {loadedCount} of {defaultsProfile.residentBudget.maxModels}
            </span>
          </div>
          <LocalAiMeter
            thin
            percent={
              defaultsProfile.residentBudget.maxModels > 0
                ? (loadedCount / defaultsProfile.residentBudget.maxModels) * 100
                : 0
            }
            label={`${name} resident models`}
            valueText={`${loadedCount} of ${defaultsProfile.residentBudget.maxModels}`}
          />
          {loadedCount >= defaultsProfile.residentBudget.maxModels ? (
            <span className="flex items-center gap-1 text-xs text-signal-awaiting">
              <TriangleAlertIcon className="size-3.5 shrink-0" />
              Budget full — the next load evicts the least-recently-used idle model first.
            </span>
          ) : null}
        </RowBlock>
      ) : null}
    </>
  );
}
