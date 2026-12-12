import { useEffect, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  machineMetricBand,
  machineMetricUsedPercent,
  type MachineMetricBand,
  type MachineMetricGpuDevice,
  type MachineMetricMount,
  type MachineMetricSnapshot,
} from "contracts/worker/metrics";
import { CpuIcon, HardDriveIcon, MemoryStickIcon, MonitorIcon } from "lucide-react";
import type { LucideIcon } from "lucide-react";

import { Tag } from "@/components/harness/group-list";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import type { RouterOutputs } from "@/lib/trpc";
import { useTRPC } from "@/lib/use-trpc";
import { cn } from "@/lib/utils";
import {
  diskSummary,
  displayMounts,
  formatBytes,
  formatPercent,
  gpuDeviceTitle,
  highLoadSummary,
  mountSummary,
  reportedLabel,
} from "./worker-metrics-format";

type WorkerList = RouterOutputs["workers"]["list"];

/**
 * Snapshot polls every second while the dialog is open. The Worker samples on its own ~20 s
 * cadence, so most ticks return the same snapshot — the point is that a new snapshot (and the
 * staleness label ticking over) shows within a second instead of up to a poll interval later.
 * The read is a Valkey-backed latest lookup, and the dialog exists only while looked at.
 */
const METRICS_REFETCH_INTERVAL_MS = 1_000;

/** `Date.now()` refreshed every second, for the dialog's last-reported label. */
function useSecondsClock(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const interval = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(interval);
  }, []);
  return now;
}
/** Mount meters shown before the rest collapse into a "+N more" line (pre-revision snapshots). */
const MOUNTS_SHOWN_MAX = 8;

/**
 * Per-Worker machine dialog (owner only), opened from the Worker's `…` menu on Settings →
 * Workers: the latest emit-only snapshot as banded meter bars — CPU (with a per-core strip),
 * memory, per-GPU utilization/VRAM, and per-partition disk — with observed-at staleness.
 * Mounted only while open, so it polls only while somebody is looking. Unavailable sections
 * read "Unavailable" — never a zero bar — and a stale snapshot's bars take the idle color.
 */
export function WorkerMachineMetricsDialog({
  workspaceId,
  worker,
  onClose,
}: {
  workspaceId: string;
  worker: WorkerList[number];
  onClose: () => void;
}) {
  const trpc = useTRPC();
  const now = useSecondsClock();
  const latestQuery = useQuery(
    trpc.workers.machineMetrics.latest.queryOptions(
      { workspace: workspaceId, workerId: worker.workerId },
      { refetchInterval: METRICS_REFETCH_INTERVAL_MS },
    ),
  );
  const latest = latestQuery.data;
  const snapshot = latest?.snapshot ?? null;
  const stale = latest?.stale ?? true;
  const highLoad = snapshot && !stale ? highLoadSummary(snapshot) : null;

  let body: ReactNode;
  if (latestQuery.isPending) {
    body = (
      <div className="flex flex-col gap-4" aria-busy="true">
        <Skeleton className="h-10" />
        <Skeleton className="h-10" />
        <Skeleton className="h-10" />
      </div>
    );
  } else if (latestQuery.isError) {
    body = <p className="text-sm text-muted-foreground">Could not load machine metrics.</p>;
  } else if (!snapshot) {
    body = (
      <p className="text-sm text-muted-foreground">
        This Worker has not reported machine metrics yet.
      </p>
    );
  } else {
    body = (
      <div className="flex max-h-[65vh] flex-col gap-5 overflow-y-auto pr-1">
        {highLoad ? (
          <p className="text-sm text-destructive">
            High load: <span className="tabular-nums">{highLoad}</span>
          </p>
        ) : null}
        <MachineMetricsSections snapshot={snapshot} stale={stale} />
      </div>
    );
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{worker.name}</DialogTitle>
          <DialogDescription className="flex flex-wrap items-center gap-2">
            <span className="tabular-nums">
              {reportedLabel(latest?.observedAt ?? null, now, stale)}
            </span>
            {latest?.stale ? <Tag>Stale</Tag> : null}
          </DialogDescription>
        </DialogHeader>
        {body}
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------------------------
// Meters
// ---------------------------------------------------------------------------------------------

const bandFill: Record<MachineMetricBand, string> = {
  normal: "bg-primary",
  elevated: "bg-signal-awaiting",
  critical: "bg-destructive",
};

/** Unfilled track tinted with the band color, so the remainder reads as the same meter, not a stripe. */
const bandTrack: Record<MachineMetricBand, string> = {
  normal: "bg-primary/10",
  elevated: "bg-signal-awaiting/15",
  critical: "bg-destructive/15",
};

/** One horizontal meter bar colored by band (idle while stale), with its value as text beside it. */
function Meter({
  label,
  percent,
  value,
  stale,
}: {
  label: string;
  percent: number;
  /** Readable measured value shown at the trailing edge, e.g. `42%` or `6 GiB of 16 GiB`. */
  value: string;
  stale: boolean;
}) {
  const band = machineMetricBand(percent);
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex min-w-0 items-baseline justify-between gap-3">
        <span className="truncate text-[13px] text-muted-foreground">{label}</span>
        <span
          className={cn(
            "shrink-0 text-sm tabular-nums",
            !stale && band === "critical" && "text-destructive",
            !stale && band === "elevated" && "text-signal-awaiting",
          )}
        >
          {value}
        </span>
      </div>
      <MeterBar percent={percent} stale={stale} label={label} valueText={value} />
    </div>
  );
}

function SectionHeading({ icon: Icon, title }: { icon: LucideIcon; title: string }) {
  return (
    <h3 className="flex items-center gap-2 text-sm font-medium">
      <Icon className="size-4 shrink-0 text-muted-foreground" />
      <span className="truncate">{title}</span>
    </h3>
  );
}

function UnavailableSection({ icon, title }: { icon: LucideIcon; title: string }) {
  return (
    <section className="flex flex-col gap-2">
      <SectionHeading icon={icon} title={title} />
      <p className="text-sm text-muted-foreground">Unavailable</p>
    </section>
  );
}

// ---------------------------------------------------------------------------------------------
// Snapshot sections
// ---------------------------------------------------------------------------------------------

/** The measured-section meters of one snapshot; unavailable sections say so instead of showing 0. */
function MachineMetricsSections({
  snapshot,
  stale,
}: {
  snapshot: MachineMetricSnapshot;
  stale: boolean;
}) {
  return (
    <>
      <CpuSection snapshot={snapshot} stale={stale} />
      <MemorySection snapshot={snapshot} stale={stale} />
      <GpuSection snapshot={snapshot} stale={stale} />
      <DiskSection snapshot={snapshot} stale={stale} />
    </>
  );
}

function CpuSection({ snapshot, stale }: { snapshot: MachineMetricSnapshot; stale: boolean }) {
  const cpu = snapshot.cpu;
  if (!cpu.available) return <UnavailableSection icon={CpuIcon} title="CPU" />;
  const cores = `${cpu.coresTotal} ${cpu.coresTotal === 1 ? "core" : "cores"}`;
  const truncated = cpu.coresTruncated ? ` · first ${cpu.perCorePercent.length} shown` : "";
  return (
    <section className="flex flex-col gap-2">
      <SectionHeading icon={CpuIcon} title="CPU" />
      {cpu.utilizationPercent !== undefined ? (
        <Meter
          label="Utilization"
          percent={cpu.utilizationPercent}
          value={formatPercent(cpu.utilizationPercent)}
          stale={stale}
        />
      ) : (
        <p className="text-sm text-muted-foreground">No utilization reading yet</p>
      )}
      <p className="text-[13px] text-muted-foreground tabular-nums">
        {cores}
        {truncated}
      </p>
      {cpu.perCorePercent.length > 1 ? (
        <PerCoreTracking percents={cpu.perCorePercent} stale={stale} />
      ) : null}
    </section>
  );
}

/**
 * Live per-core tracking: one labeled column per core, fill height = that core's utilization
 * right now (its index below, exact percent on hover). Colors follow the same bands as the
 * aggregate meter, and the peak-core readout reconciles a low aggregate with individual pegged
 * cores. An idle core is an empty track — no minimum-height dash pretending to be a reading.
 */
function PerCoreTracking({ percents, stale }: { percents: number[]; stale: boolean }) {
  const peak = Math.max(...percents);
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-[13px] text-muted-foreground">Per core</span>
        <span className="text-[13px] text-muted-foreground tabular-nums">
          peak {formatPercent(peak)}
        </span>
      </div>
      <div
        role="img"
        aria-label={`Per-core utilization by core index, peak core at ${formatPercent(peak)}`}
        className="flex flex-wrap gap-x-1 gap-y-2"
      >
        {percents.map((percent, index) => (
          <div
            // oxlint-disable-next-line react/no-array-index-key -- columns are positional: the index is the core's identity and the list never reorders
            key={index}
            title={`Core ${index}: ${formatPercent(percent)}`}
            className="flex min-w-4 flex-col items-center gap-1"
          >
            <div className="flex h-10 w-2.5 items-end overflow-hidden rounded-[3px] bg-tag">
              <div
                className={cn(
                  "w-full transition-[height] duration-500 ease-out motion-reduce:transition-none",
                  stale ? "bg-signal-idle" : bandFill[machineMetricBand(percent)],
                )}
                style={{ height: `${Math.min(100, Math.max(0, percent))}%` }}
              />
            </div>
            <span className="text-[10px] leading-none text-muted-foreground tabular-nums">
              {index}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function MemorySection({ snapshot, stale }: { snapshot: MachineMetricSnapshot; stale: boolean }) {
  const memory = snapshot.memory;
  if (!memory.available) return <UnavailableSection icon={MemoryStickIcon} title="Memory" />;
  const percent = machineMetricUsedPercent(memory.usedBytes, memory.totalBytes);
  const available =
    memory.availableBytes !== undefined ? `${formatBytes(memory.availableBytes)} available` : null;
  return (
    <section className="flex flex-col gap-2">
      <SectionHeading icon={MemoryStickIcon} title="Memory" />
      <Meter
        label="Used"
        percent={percent}
        value={`${formatBytes(memory.usedBytes)} of ${formatBytes(memory.totalBytes)}`}
        stale={stale}
      />
      {available ? (
        <p className="text-[13px] text-muted-foreground tabular-nums">{available}</p>
      ) : null}
    </section>
  );
}

function GpuSection({ snapshot, stale }: { snapshot: MachineMetricSnapshot; stale: boolean }) {
  if (!snapshot.gpu.available) return <UnavailableSection icon={MonitorIcon} title="Graphics" />;
  if (snapshot.gpu.devices.length === 0) {
    return (
      <section className="flex flex-col gap-2">
        <SectionHeading icon={MonitorIcon} title="Graphics" />
        <p className="text-sm text-muted-foreground">No devices reported</p>
      </section>
    );
  }
  return (
    <>
      {snapshot.gpu.devices.map((device) => (
        <GpuDeviceSection key={device.index} device={device} stale={stale} />
      ))}
    </>
  );
}

function GpuDeviceSection({ device, stale }: { device: MachineMetricGpuDevice; stale: boolean }) {
  const extras: string[] = [];
  if (device.temperatureCelsius !== undefined) {
    extras.push(`${Math.round(device.temperatureCelsius)}°C`);
  }
  if (device.powerWatts !== undefined) extras.push(`${Math.round(device.powerWatts)} W`);
  const vramPercent =
    device.vramUsedBytes !== undefined && device.vramTotalBytes !== undefined
      ? machineMetricUsedPercent(device.vramUsedBytes, device.vramTotalBytes)
      : undefined;
  let vram: ReactNode = null;
  if (
    vramPercent !== undefined &&
    device.vramUsedBytes !== undefined &&
    device.vramTotalBytes !== undefined
  ) {
    vram = (
      <Meter
        label="VRAM"
        percent={vramPercent}
        value={`${formatBytes(device.vramUsedBytes)} of ${formatBytes(device.vramTotalBytes)}`}
        stale={stale}
      />
    );
  } else if (device.vramUsedBytes !== undefined) {
    vram = (
      <p className="text-sm text-muted-foreground tabular-nums">
        {formatBytes(device.vramUsedBytes)} VRAM used
      </p>
    );
  }
  return (
    <section className="flex flex-col gap-2">
      <SectionHeading icon={MonitorIcon} title={gpuDeviceTitle(device)} />
      {device.utilizationPercent !== undefined ? (
        <Meter
          label="Utilization"
          percent={device.utilizationPercent}
          value={formatPercent(device.utilizationPercent)}
          stale={stale}
        />
      ) : null}
      {vram}
      {extras.length > 0 ? (
        <p className="text-[13px] text-muted-foreground tabular-nums">{extras.join(" · ")}</p>
      ) : null}
    </section>
  );
}

function DiskSection({ snapshot, stale }: { snapshot: MachineMetricSnapshot; stale: boolean }) {
  const disk = snapshot.disk;
  if (!disk.available) return <UnavailableSection icon={HardDriveIcon} title="Disk" />;
  const mounts = displayMounts(disk.mounts);
  const shown = mounts.slice(0, MOUNTS_SHOWN_MAX);
  const hidden = mounts.length - shown.length;
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-col gap-2">
        <SectionHeading icon={HardDriveIcon} title="Disk" />
        <p className="text-[13px] text-muted-foreground tabular-nums">
          {diskSummary(snapshot) ?? "No throughput reading yet"}
        </p>
      </div>
      {shown.map((mount) => (
        <MountMeter key={mount.mountPoint} mount={mount} stale={stale} />
      ))}
      {hidden > 0 || disk.mountsTruncated ? (
        <p className="text-[13px] text-muted-foreground">
          {hidden > 0 ? `+${hidden} more mounts` : "More mounts not shown"}
        </p>
      ) : null}
    </section>
  );
}

function MountMeter({ mount, stale }: { mount: MachineMetricMount; stale: boolean }) {
  const percent = machineMetricUsedPercent(mount.totalBytes - mount.freeBytes, mount.totalBytes);
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex min-w-0 items-baseline justify-between gap-3">
        <span className="truncate font-mono text-[13px]" title={mount.mountPoint}>
          {mount.mountPoint}
        </span>
        <span className="shrink-0 text-[13px] text-muted-foreground tabular-nums">
          {mountSummary(mount)}
        </span>
      </div>
      <MeterBar percent={percent} stale={stale} label={`Disk used on ${mount.mountPoint}`} />
    </div>
  );
}

/** The bar itself; `Meter` adds a label/value line above it, mounts render their own. */
function MeterBar({
  percent,
  stale,
  label,
  valueText,
}: {
  percent: number;
  stale: boolean;
  label: string;
  valueText?: string;
}) {
  const band = machineMetricBand(percent);
  const clamped = Math.min(100, Math.max(0, percent));
  return (
    <div
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(clamped)}
      aria-valuetext={valueText ?? `${Math.round(clamped)}% used`}
      data-band={stale ? "stale" : band}
      className={cn(
        "h-2 overflow-hidden rounded-full",
        stale ? "bg-signal-idle/15" : bandTrack[band],
      )}
    >
      <div
        className={cn(
          "h-full rounded-full transition-[width] duration-500 ease-out motion-reduce:transition-none",
          stale ? "bg-signal-idle" : bandFill[band],
        )}
        style={{ width: `${clamped}%` }}
      />
    </div>
  );
}
