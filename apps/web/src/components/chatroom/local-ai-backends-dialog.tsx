import type { ReactNode } from "react";

import type { BackendListEntry } from "./local-ai-preflight";
import { groupBackendEntries } from "./local-ai-preflight";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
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
 * One custom-engine group under its accordion: the heading names the group and its count, and
 * the rows inside are the unchanged backend rows. Rendered only when the group is non-empty,
 * as an `<li>` of the Worker's Group list holding a nested list — valid Row geometry, with
 * the accordion merely collapsing or showing the same rows.
 */
function CustomBackendGroup({
  label,
  entries,
  renderRow,
}: {
  label: string;
  entries: LocalAiBackendEntry[];
  renderRow: (entry: LocalAiBackendEntry) => ReactNode;
}) {
  return (
    <li className="border-b last:border-b-0">
      <Accordion type="multiple">
        <AccordionItem value={label} className="data-open:bg-transparent">
          <AccordionTrigger className="min-h-12 px-0 py-2.5 hover:no-underline">
            {label} ({entries.length})
          </AccordionTrigger>
          <AccordionContent className="px-0 pb-0">
            <ul>{entries.map(renderRow)}</ul>
          </AccordionContent>
        </AccordionItem>
      </Accordion>
    </li>
  );
}

/**
 * Backends management pop-up, opened from the Backends button beside Pull model: every
 * Worker's detected backends with their Install…/Default loads… actions, kept out of the
 * model list so models stay the primary surface. Standard engines list flat; the custom
 * family hides under an "available" and an "unavailable" accordion (each only when it has
 * entries), split by whether the Worker reports the custom backend usable. Choosing an
 * action hands over to that backend's own pop-up; this list runs nothing itself.
 */
export function LocalAiBackendsDialog({
  workers,
  onInstall,
  onRecover,
  onConfigure,
  onUninstall,
  onOpenChange,
}: {
  workers: readonly LocalAiWorkerBackends[];
  onInstall: (workerId: string, workerName: string, entry: LocalAiBackendEntry) => void;
  onRecover: (workerId: string, entry: LocalAiBackendEntry, action: "start" | "restart") => void;
  onConfigure: (workerId: string, workerName: string, entry: LocalAiBackendEntry) => void;
  onUninstall: (workerId: string, workerName: string, entry: LocalAiBackendEntry) => void;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Backends</DialogTitle>
          <DialogDescription>Manage inference engines on your Workers.</DialogDescription>
        </DialogHeader>
        {workers.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No Workers have reported local AI backends yet.
          </p>
        ) : (
          workers.map((worker) => {
            const groups = groupBackendEntries(worker.backends);
            const renderRow = (backend: LocalAiBackendEntry) => (
              <LocalAiBackendRow
                key={`${backend.engineReport.engine}:${backend.modelId ?? ""}`}
                entry={backend}
                actionsDisabled={backend.actionsDisabled}
                defaultsProfile={backend.defaultsProfile}
                onInstall={() => onInstall(worker.workerId, worker.workerName, backend)}
                onRecover={(action) => onRecover(worker.workerId, backend, action)}
                onConfigure={() => onConfigure(worker.workerId, worker.workerName, backend)}
                onUninstall={() => onUninstall(worker.workerId, worker.workerName, backend)}
              />
            );
            return (
              <GroupList
                key={worker.workerId}
                title={worker.workerName}
                description={worker.stale ? "Last reported state" : undefined}
              >
                {worker.backends.length === 0 ? (
                  <li className="py-3 text-sm text-muted-foreground">No backends detected.</li>
                ) : (
                  <>
                    {groups.standard.map(renderRow)}
                    {groups.customAvailable.length > 0 ? (
                      <CustomBackendGroup
                        label="Custom engines — available"
                        entries={groups.customAvailable}
                        renderRow={renderRow}
                      />
                    ) : null}
                    {groups.customUnavailable.length > 0 ? (
                      <CustomBackendGroup
                        label="Custom engines — unavailable"
                        entries={groups.customUnavailable}
                        renderRow={renderRow}
                      />
                    ) : null}
                  </>
                )}
              </GroupList>
            );
          })
        )}
      </DialogContent>
    </Dialog>
  );
}
