import type { BackendListEntry } from "./local-ai-preflight";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { GroupList } from "@/components/harness/group-list";
import { LocalAiBackendRow } from "./local-ai-backend-row";

/** One backend ready for the backends list: its computed row facts plus this Worker's action state. */
export interface LocalAiBackendEntry extends BackendListEntry {
  actionsDisabled: boolean;
  defaultsProfile?: { residentBudget?: { maxModels: number } };
}

/** One Worker's backends as the Backends button lists them. */
export interface LocalAiWorkerBackends {
  workerId: string;
  workerName: string;
  stale: boolean;
  backends: LocalAiBackendEntry[];
}

/**
 * Backends management pop-up, opened from the Backends button beside Pull model: every
 * Worker's detected backends with their Install…/Configure… actions, kept out of the
 * model list so models stay the primary surface. Choosing an action hands over to that
 * backend's own pop-up; this list runs nothing itself.
 */
export function LocalAiBackendsDialog({
  workers,
  onInstall,
  onConfigure,
  onUninstall,
  onOpenChange,
}: {
  workers: readonly LocalAiWorkerBackends[];
  onInstall: (workerId: string, workerName: string, entry: LocalAiBackendEntry) => void;
  onConfigure: (workerId: string, workerName: string, entry: LocalAiBackendEntry) => void;
  onUninstall: (workerId: string, workerName: string, entry: LocalAiBackendEntry) => void;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Backends</DialogTitle>
          <DialogDescription>
            Inference backends detected on your Workers. Install pulls what needs no privilege;
            Configure saves engine defaults for future starts and pulls.
          </DialogDescription>
        </DialogHeader>
        {workers.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No Workers have reported local AI backends yet.
          </p>
        ) : (
          workers.map((worker) => (
            <GroupList
              key={worker.workerId}
              title={worker.workerName}
              description={worker.stale ? "Last reported state" : undefined}
            >
              {worker.backends.length === 0 ? (
                <li className="py-3 text-sm text-muted-foreground">No backends detected.</li>
              ) : (
                worker.backends.map((backend) => (
                  <LocalAiBackendRow
                    key={`${backend.engineReport.engine}:${backend.modelId ?? ""}`}
                    entry={backend}
                    actionsDisabled={backend.actionsDisabled}
                    defaultsProfile={backend.defaultsProfile}
                    onInstall={() => onInstall(worker.workerId, worker.workerName, backend)}
                    onConfigure={() => onConfigure(worker.workerId, worker.workerName, backend)}
                    onUninstall={() => onUninstall(worker.workerId, worker.workerName, backend)}
                  />
                ))
              )}
            </GroupList>
          ))
        )}
      </DialogContent>
    </Dialog>
  );
}
