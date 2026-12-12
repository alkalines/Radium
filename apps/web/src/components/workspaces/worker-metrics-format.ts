import {
  machineMetricCritical,
  type MachineMetricGpuDevice,
  type MachineMetricMount,
  type MachineMetricSnapshot,
} from "contracts/worker/metrics";

import { formatRelativeTime } from "@/components/home/recency";

/*
 * Display formatting for Worker machine metrics (Settings → Workers, owner only). Pure helpers so
 * the unavailable-vs-measured distinction is testable: an unavailable section formats to `null`
 * (the panel renders "Unavailable"), never to a zeroed figure.
 */

const byteUnits = ["B", "KiB", "MiB", "GiB", "TiB"] as const;

/** Binary byte size, e.g. `6.0 GiB`; whole units under 10 and bytes stay exact. */
export function formatBytes(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < byteUnits.length - 1) {
    value /= 1024;
    unit += 1;
  }
  if (unit === 0) return `${Math.round(value)} B`;
  const rounded = value >= 10 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${rounded} ${byteUnits[unit]}`;
}

/** Throughput, e.g. `1.5 MiB/s`. */
export function formatBytesPerSecond(bytesPerSecond: number): string {
  return `${formatBytes(bytesPerSecond)}/s`;
}

/** Utilization percent without false precision: `42%`, or one decimal when fractional. */
export function formatPercent(percent: number): string {
  return Number.isInteger(percent) ? `${percent}%` : `${percent.toFixed(1)}%`;
}

/** "Last reported 5m ago" for a snapshot; absolute date while the presence clock has not started. */
export function reportedLabel(observedAt: number | null, now: number, stale: boolean): string {
  if (observedAt === null) return "No machine metrics yet";
  let when: string;
  if (now <= 0) {
    when = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(
      new Date(observedAt),
    );
  } else {
    const relative = formatRelativeTime(observedAt, now);
    when = relative === "now" ? "just now" : `${relative} ago`;
  }
  return stale ? `Last reported ${when}` : `Reported ${when}`;
}

/** CPU aggregate line, or `null` when CPU is unavailable on the host. */
export function cpuSummary(snapshot: MachineMetricSnapshot): string | null {
  if (!snapshot.cpu.available) return null;
  const parts: string[] = [];
  if (snapshot.cpu.utilizationPercent !== undefined) {
    parts.push(formatPercent(snapshot.cpu.utilizationPercent));
  }
  parts.push(`${snapshot.cpu.coresTotal} ${snapshot.cpu.coresTotal === 1 ? "core" : "cores"}`);
  if (snapshot.cpu.coresTruncated) parts.push(`first ${snapshot.cpu.perCorePercent.length} shown`);
  if (snapshot.cpu.utilizationPercent === undefined) parts.push("no utilization reading yet");
  return parts.join(" · ");
}

/** RAM line, or `null` when memory figures are unavailable on the host. */
export function memorySummary(snapshot: MachineMetricSnapshot): string | null {
  if (!snapshot.memory.available) return null;
  const parts = [
    `${formatBytes(snapshot.memory.usedBytes)} of ${formatBytes(snapshot.memory.totalBytes)} used`,
  ];
  if (snapshot.memory.availableBytes !== undefined) {
    parts.push(`${formatBytes(snapshot.memory.availableBytes)} available`);
  }
  return parts.join(" · ");
}

/** Disk throughput line, or `null` when disk figures are unavailable on the host. */
export function diskSummary(snapshot: MachineMetricSnapshot): string | null {
  if (!snapshot.disk.available) return null;
  const parts: string[] = [];
  if (snapshot.disk.readBytesPerSecond !== undefined) {
    parts.push(`Read ${formatBytesPerSecond(snapshot.disk.readBytesPerSecond)}`);
  }
  if (snapshot.disk.writeBytesPerSecond !== undefined) {
    parts.push(`Write ${formatBytesPerSecond(snapshot.disk.writeBytesPerSecond)}`);
  }
  return parts.length > 0 ? parts.join(" · ") : "No throughput reading yet";
}

/** One mount's free/total line (the panel renders the mount point as Machine text beside it). */
export function mountSummary(mount: MachineMetricMount): string {
  return `${formatBytes(mount.freeBytes)} free of ${formatBytes(mount.totalBytes)}`;
}

/**
 * Row title for one GPU device: `GPU 0: AMD Radeon RX 9060 XT`. A hex PCI id reported as the
 * vendor (`0x1002`, as older Workers sent) is never shown as identity — model wins, then a
 * human vendor name, then the bare index.
 */
export function gpuDeviceTitle(device: MachineMetricGpuDevice): string {
  const vendor = device.vendor?.trim();
  let humanVendor: string | undefined;
  if (vendor && !/^0x[0-9a-f]+$/i.test(vendor)) {
    humanVendor = /advanced micro devices/i.test(vendor) ? "AMD" : vendor;
  }
  const name = device.model ?? humanVendor;
  return name ? `GPU ${device.index}: ${name}` : `GPU ${device.index}`;
}

/** One device's figures joined; only fields the host reported appear. */
export function gpuDeviceSummary(device: MachineMetricGpuDevice): string {
  const parts: string[] = [];
  if (device.vramUsedBytes !== undefined && device.vramTotalBytes !== undefined) {
    parts.push(
      `${formatBytes(device.vramUsedBytes)} of ${formatBytes(device.vramTotalBytes)} VRAM`,
    );
  } else if (device.vramUsedBytes !== undefined) {
    parts.push(`${formatBytes(device.vramUsedBytes)} VRAM used`);
  } else if (device.vramTotalBytes !== undefined) {
    parts.push(`${formatBytes(device.vramTotalBytes)} VRAM`);
  }
  if (device.utilizationPercent !== undefined) {
    parts.push(`${formatPercent(device.utilizationPercent)} utilized`);
  }
  if (device.temperatureCelsius !== undefined) {
    parts.push(`${Math.round(device.temperatureCelsius)}°C`);
  }
  if (device.powerWatts !== undefined) parts.push(`${Math.round(device.powerWatts)} W`);
  return parts.length > 0 ? parts.join(" · ") : "No figures reported";
}

/**
 * Mounts to show meters for: entries with identical total/free space are one filesystem seen at
 * several paths (bind mounts, btrfs subvolumes — including every snapshot stored before the
 * Worker collector reported real partitions only), so keep the shortest path per space signature
 * and drop the rest. Order follows first appearance in the snapshot.
 */
export function displayMounts(mounts: MachineMetricMount[]): MachineMetricMount[] {
  const bySpace = new Map<string, MachineMetricMount>();
  for (const mount of mounts) {
    const key = `${mount.totalBytes}:${mount.freeBytes}`;
    const existing = bySpace.get(key);
    if (!existing || mount.mountPoint.length < existing.mountPoint.length) {
      bySpace.set(key, mount);
    }
  }
  return [...bySpace.values()];
}

/** `CPU 96% · Memory 91%` for the resources a snapshot already shows critical, or `null`. */
export function highLoadSummary(snapshot: MachineMetricSnapshot): string | null {
  const critical = machineMetricCritical(snapshot);
  if (critical.length === 0) return null;
  return critical.map((alert) => `${alert.label} ${formatPercent(alert.percent)}`).join(" · ");
}
