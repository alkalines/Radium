import { useQuery } from "@tanstack/react-query";
import type { MachineMetricSnapshot } from "contracts/worker/metrics";
import { CpuIcon, HardDriveIcon, MemoryStickIcon, MonitorIcon } from "lucide-react";

import { GroupList, Row, RowBlock, Tag } from "@/components/harness/group-list";
import { Skeleton } from "@/components/ui/skeleton";
import type { RouterOutputs } from "@/lib/trpc";
import { useTRPC } from "@/lib/use-trpc";
import {
  cpuSummary,
  diskSummary,
  gpuDeviceSummary,
  gpuDeviceTitle,
  historyLine,
  memorySummary,
  mountSummary,
  reportedLabel,
} from "./worker-metrics-format";
import { useWorkerPresenceClock } from "./worker-presence";

type WorkerList = RouterOutputs["workers"]["list"];

/** Snapshot polls at this cadence, inside the Worker's own ~20 s sampling cadence. */
const METRICS_REFETCH_INTERVAL_MS = 15_000;
/** History samples shown under the latest figures. */
const HISTORY_LINES_MAX = 5;
/** History samples fetched per Worker (bounded by the server read). */
const HISTORY_FETCH_MAX = 12;

/**
 * Settings → Workers machine panels (owner only): one group per active Worker with its latest
 * emit-only CPU/GPU/RAM/disk snapshot, observed-at staleness, and a short history. Unavailable
 * sections read "Unavailable" — never zero — and a Worker that has never reported says so.
 */
export function WorkerMachineMetricsPanel({
  workspaceId,
  workers,
}: {
  workspaceId: string;
  workers: WorkerList[number][];
}) {
  const active = workers.filter((worker) => worker.status === "active");
  if (active.length === 0) return null;
  return (
    <>
      {active.map((worker) => (
        <WorkerMachineMetricsGroup
          key={worker.workerId}
          workspaceId={workspaceId}
          workerId={worker.workerId}
          workerName={worker.name}
        />
      ))}
    </>
  );
}

function WorkerMachineMetricsGroup({
  workspaceId,
  workerId,
  workerName,
}: {
  workspaceId: string;
  workerId: string;
  workerName: string;
}) {
  const trpc = useTRPC();
  const now = useWorkerPresenceClock();
  const latestQuery = useQuery(
    trpc.workers.machineMetrics.latest.queryOptions(
      { workspace: workspaceId, workerId },
      { refetchInterval: METRICS_REFETCH_INTERVAL_MS },
    ),
  );
  const historyQuery = useQuery(
    trpc.workers.machineMetrics.history.queryOptions(
      { workspace: workspaceId, workerId, limit: HISTORY_FETCH_MAX },
      { refetchInterval: METRICS_REFETCH_INTERVAL_MS },
    ),
  );
  const latest = latestQuery.data;
  const snapshot = latest?.snapshot ?? null;
  const description = (
    <span className="flex flex-wrap items-center gap-2">
      <span className="tabular-nums">
        {reportedLabel(latest?.observedAt ?? null, now, latest?.stale ?? true)}
      </span>
      {latest?.stale ? <Tag>Stale</Tag> : null}
    </span>
  );

  if (latestQuery.isPending) {
    return (
      <GroupList title={workerName} description={description}>
        <RowBlock>
          <Skeleton className="h-8" />
        </RowBlock>
      </GroupList>
    );
  }
  if (latestQuery.isError || !snapshot) {
    return (
      <GroupList title={workerName} description={description}>
        <RowBlock className="text-sm text-muted-foreground">
          {latestQuery.isError
            ? "Could not load machine metrics."
            : "This Worker has not reported machine metrics yet."}
        </RowBlock>
      </GroupList>
    );
  }

  const history = historyQuery.data?.slice(0, HISTORY_LINES_MAX) ?? [];

  return (
    <GroupList title={workerName} description={description}>
      <MachineMetricsSections snapshot={snapshot} />
      {history.length > 1 ? (
        <RowBlock>
          <ul className="space-y-1 text-sm text-muted-foreground tabular-nums">
            {history.map((sample) => (
              <li key={`${sample.observedAt}-${historyLine(sample)}`}>{historyLine(sample)}</li>
            ))}
          </ul>
        </RowBlock>
      ) : null}
    </GroupList>
  );
}

/** The measured-section rows of one snapshot; unavailable sections say so instead of showing 0. */
function MachineMetricsSections({ snapshot }: { snapshot: MachineMetricSnapshot }) {
  return (
    <>
      <Row icon={CpuIcon} title="CPU" description={cpuSummary(snapshot) ?? "Unavailable"} />
      <Row
        icon={MemoryStickIcon}
        title="Memory"
        description={memorySummary(snapshot) ?? "Unavailable"}
      />
      <Row icon={HardDriveIcon} title="Disk" description={diskSummary(snapshot) ?? "Unavailable"} />
      {snapshot.disk.available && snapshot.disk.mounts.length > 0 ? (
        <RowBlock>
          <ul className="space-y-1 text-sm text-muted-foreground">
            {snapshot.disk.mounts.map((mount) => (
              <li key={mount.mountPoint} className="flex flex-wrap items-baseline gap-x-2">
                <span className="font-mono text-[13px]" title={mount.mountPoint}>
                  {mount.mountPoint}
                </span>
                <span className="tabular-nums">{mountSummary(mount)}</span>
              </li>
            ))}
            {snapshot.disk.mountsTruncated ? <li>More mounts not shown.</li> : null}
          </ul>
        </RowBlock>
      ) : null}
      {snapshot.gpu.available ? (
        snapshot.gpu.devices.map((device) => (
          <Row
            key={device.index}
            icon={MonitorIcon}
            title={gpuDeviceTitle(device)}
            description={gpuDeviceSummary(device)}
          />
        ))
      ) : (
        <Row icon={MonitorIcon} title="Graphics" description="Unavailable" />
      )}
    </>
  );
}
