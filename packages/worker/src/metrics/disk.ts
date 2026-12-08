import { readFile, statfs } from "node:fs/promises";
import {
  WORKER_MACHINE_METRICS_MAX_MOUNTS,
  type MachineMetricDisk,
} from "contracts/worker/metrics";

/** One whole disk's cumulative read/write volume in bytes, from `/proc/diskstats` sectors. */
export interface DiskCounter {
  name: string;
  readBytes: number;
  writeBytes: number;
}

/** Injected disk sources; each is replaceable in tests without touching the host. */
export interface DiskSources {
  /** `/proc/diskstats` text, or `null` where the platform has no such counters. */
  readDiskstats?: () => Promise<string | null>;
  /** `/proc/mounts` text, or `null` where the platform has no such list. */
  readMounts?: () => Promise<string | null>;
  /** `statfs` of one mount point (defaults to `node:fs/promises` `statfs`). */
  statfs?: (mountPoint: string) => Promise<{ bsize: number; blocks: number; bfree: number }>;
  /** Clock seam for the throughput interval. */
  now?: () => number;
}

/** Filesystem types that are kernel plumbing rather than a user's disk. */
const PSEUDO_FILESYSTEMS: ReadonlySet<string> = new Set([
  "autofs",
  "binfmt_misc",
  "bpf",
  "cgroup",
  "cgroup2",
  "configfs",
  "debugfs",
  "devpts",
  "devtmpfs",
  "fusectl",
  "hugetlbfs",
  "mqueue",
  "nsfs",
  "proc",
  "pstore",
  "securityfs",
  "selinuxfs",
  "sysfs",
  "tmpfs",
  "tracefs",
]);

/**
 * Parse `/proc/diskstats` into per-disk cumulative byte counters (sectors are 512-byte units).
 *
 * Whole-disk heuristic: only whole-disk device names are aggregated — `sdX`/`vdX`/`xvdX`/`hdX`
 * (no partition number), `nvmeXnY` (no `pN` suffix) and `mmcblkN` (no `pN` suffix). Loop and
 * RAM devices (`loop*`, `ram*`) and partitions (`sda1`, `nvme0n1p1`, …) are excluded so a
 * partition never double-counts the disk it lives on.
 */
export function parseDiskstats(text: string): DiskCounter[] {
  const counters: DiskCounter[] = [];
  for (const line of text.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 10) continue;
    const name = fields[2];
    if (!name || !isWholeDisk(name)) continue;
    const sectorsRead = Number(fields[5]);
    const sectorsWritten = Number(fields[9]);
    if (!Number.isFinite(sectorsRead) || !Number.isFinite(sectorsWritten)) continue;
    counters.push({
      name,
      readBytes: sectorsRead * 512,
      writeBytes: sectorsWritten * 512,
    });
  }
  return counters;
}

function isWholeDisk(name: string): boolean {
  if (name.startsWith("loop") || name.startsWith("ram")) return false;
  return (
    /^(?:sd|vd|xvd|hd)[a-z]+$/.test(name) || /^nvme\d+n\d+$/.test(name) || /^mmcblk\d+$/.test(name)
  );
}

/**
 * Whether a `/proc/mounts` source is a real block partition, i.e. the only mounts whose space a
 * snapshot reports: `sd`/`vd`/`xvd`/`hd` devices and partitions, NVMe/eMMC namespaces and their
 * partitions, and `/dev/mapper/*` volumes (LVM, LUKS). Loop and RAM devices are plumbing, not a
 * machine's disks, so snap images never qualify; anything not under `/dev/` — overlays, FUSE,
 * network shares, pseudo filesystems — is not a mounted partition either.
 */
function isPartitionDevice(source: string): boolean {
  if (!source.startsWith("/dev/")) return false;
  const device = source.slice("/dev/".length);
  if (device.startsWith("loop") || device.startsWith("ram")) return false;
  if (device.startsWith("mapper/")) return device.length > "mapper/".length;
  return (
    /^(?:sd|vd|xvd|hd)[a-z]+\d*$/.test(device) ||
    /^nvme\d+n\d+(?:p\d+)?$/.test(device) ||
    /^mmcblk\d+(?:p\d+)?$/.test(device)
  );
}

/**
 * Parse the mount points of `/proc/mounts` in file order, keeping only real-partition mounts (see
 * {@link isPartitionDevice}) outside the `/proc`, `/sys` and `/dev` trees. The same source device
 * mounted or bind-mounted at several points (or several btrfs subvolumes on one device) reports
 * once, at its first occurrence, so one filesystem's space is never listed twice. Octal escapes
 * in mount points (`\040` for a space, …) are decoded.
 */
export function parseMounts(text: string): string[] {
  const mountPoints: string[] = [];
  const seenSources = new Set<string>();
  const seenMountPoints = new Set<string>();
  for (const line of text.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 3) continue;
    const source = fields[0] ?? "";
    const mountPoint = (fields[1] ?? "").replace(/\\([0-7]{3})/g, (_escape, octal: string) =>
      String.fromCharCode(Number.parseInt(octal, 8)),
    );
    const filesystemType = fields[2] ?? "";
    if (!mountPoint || PSEUDO_FILESYSTEMS.has(filesystemType)) continue;
    if (!isPartitionDevice(source)) continue;
    if (
      mountPoint === "/proc" ||
      mountPoint === "/sys" ||
      mountPoint === "/dev" ||
      mountPoint.startsWith("/proc/") ||
      mountPoint.startsWith("/sys/") ||
      mountPoint.startsWith("/dev/")
    ) {
      continue;
    }
    if (seenSources.has(source) || seenMountPoints.has(mountPoint)) continue;
    seenSources.add(source);
    seenMountPoints.add(mountPoint);
    mountPoints.push(mountPoint);
  }
  return mountPoints;
}

async function readHostDiskstats(): Promise<string | null> {
  if (process.platform !== "linux") return null;
  try {
    return await readFile("/proc/diskstats", "utf8");
  } catch {
    return null;
  }
}

async function readHostMounts(): Promise<string | null> {
  if (process.platform !== "linux") return null;
  try {
    return await readFile("/proc/mounts", "utf8");
  } catch {
    return null;
  }
}

/**
 * Create the disk collector holding the previous tick's counters and time in its closure.
 *
 * Throughput is a delta of cumulative counters over the elapsed interval, summed over the
 * whole disks present at both ticks; the first tick (or a tick with no elapsed time) omits the
 * throughput fields rather than fabricating a rate from a zero baseline. Mount space comes from
 * `statfs` per real-partition mount point (see {@link parseMounts}; bounded at
 * `WORKER_MACHINE_METRICS_MAX_MOUNTS` with
 * `mountsTruncated` flagging the cap); one failing `statfs` skips only that mount. Off Linux —
 * or when the mount list cannot be read — the honest bounded fallback is the root mount `/`
 * alone. When neither counters nor any mount produce data the section is unavailable.
 */
export function createDiskCollector(sources: DiskSources = {}) {
  const readDiskstats = sources.readDiskstats ?? readHostDiskstats;
  const readMounts = sources.readMounts ?? readHostMounts;
  const statfsOf = sources.statfs ?? statfs;
  const now = sources.now ?? Date.now;
  let previous: DiskCounter[] | undefined;
  let previousAt: number | undefined;

  return async (): Promise<MachineMetricDisk> => {
    const tickAt = now();

    let throughput: { readBytesPerSecond?: number; writeBytesPerSecond?: number } = {};
    const diskstatsText = await readDiskstats();
    if (diskstatsText !== null) {
      const current = parseDiskstats(diskstatsText);
      if (previous && previousAt !== undefined && tickAt > previousAt && current.length > 0) {
        const elapsedSeconds = (tickAt - previousAt) / 1000;
        const beforeByName = new Map(previous.map((counter) => [counter.name, counter]));
        let readDelta = 0;
        let writeDelta = 0;
        for (const counter of current) {
          const before = beforeByName.get(counter.name);
          if (!before) continue;
          readDelta += Math.max(0, counter.readBytes - before.readBytes);
          writeDelta += Math.max(0, counter.writeBytes - before.writeBytes);
        }
        throughput = {
          readBytesPerSecond: Math.round(readDelta / elapsedSeconds),
          writeBytesPerSecond: Math.round(writeDelta / elapsedSeconds),
        };
      }
      previous = current;
      previousAt = tickAt;
    }

    const mountsText = await readMounts();
    const candidates = mountsText === null ? ["/"] : parseMounts(mountsText);
    const collected: { mountPoint: string; totalBytes: number; freeBytes: number }[] = [];
    for (const mountPoint of candidates) {
      if (mountPoint.length < 1 || mountPoint.length > 255) continue;
      let stats: { bsize: number; blocks: number; bfree: number };
      try {
        stats = await statfsOf(mountPoint);
      } catch {
        continue;
      }
      const totalBytes = stats.bsize * stats.blocks;
      const freeBytes = stats.bsize * stats.bfree;
      if (!Number.isFinite(totalBytes) || !Number.isFinite(freeBytes)) continue;
      collected.push({
        mountPoint,
        totalBytes: Math.floor(Math.max(0, totalBytes)),
        freeBytes: Math.floor(Math.max(0, Math.min(freeBytes, totalBytes))),
      });
    }

    if (collected.length === 0 && throughput.readBytesPerSecond === undefined) {
      return { available: false };
    }
    return {
      available: true,
      ...throughput,
      mounts: collected.slice(0, WORKER_MACHINE_METRICS_MAX_MOUNTS),
      mountsTruncated: collected.length > WORKER_MACHINE_METRICS_MAX_MOUNTS,
    };
  };
}
