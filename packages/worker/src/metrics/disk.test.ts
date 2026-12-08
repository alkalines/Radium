import { describe, expect, test } from "vitest";
import { WORKER_MACHINE_METRICS_MAX_MOUNTS } from "contracts/worker/metrics";
import { createDiskCollector, parseDiskstats, parseMounts } from "./disk.js";

// major minor name reads readsMerged sectorsRead msReading writes writesMerged sectorsWritten ...
function diskstatsLine(name: string, sectorsRead: number, sectorsWritten: number): string {
  return `8 0 ${name} 10 0 ${sectorsRead} 5 20 0 ${sectorsWritten} 6 0 0 0 0`;
}

const MOUNTS = [
  "proc /proc proc rw,nosuid 0 0",
  "sysfs /sys sysfs rw 0 0",
  "devtmpfs /dev devtmpfs rw 0 0",
  "/dev/sda1 / ext4 rw,relatime 0 0",
  "tmpfs /run tmpfs rw 0 0",
  "/dev/sdb1 /data ext4 rw 0 0",
  "/dev/sdb1 /data ext4 rw 0 0",
  "cgroup2 /sys/fs/cgroup cgroup2 rw 0 0",
  "/dev/sdc1 /mnt/my\\040disk ext4 rw 0 0",
].join("\n");

describe("parseDiskstats", () => {
  test("aggregates whole disks only, converting 512-byte sectors", () => {
    const text = [
      diskstatsLine("sda", 2048, 1024),
      diskstatsLine("sda1", 999999, 999999),
      diskstatsLine("loop0", 888888, 888888),
      diskstatsLine("ram0", 777777, 777777),
      diskstatsLine("nvme0n1", 4096, 2048),
      diskstatsLine("nvme0n1p1", 666666, 666666),
      diskstatsLine("mmcblk0", 100, 50),
      diskstatsLine("mmcblk0p1", 555555, 555555),
      "garbage line",
    ].join("\n");
    expect(parseDiskstats(text)).toEqual([
      { name: "sda", readBytes: 2048 * 512, writeBytes: 1024 * 512 },
      { name: "nvme0n1", readBytes: 4096 * 512, writeBytes: 2048 * 512 },
      { name: "mmcblk0", readBytes: 100 * 512, writeBytes: 50 * 512 },
    ]);
  });
});

describe("parseMounts", () => {
  test("keeps real mounts in order, skipping pseudo trees and duplicates", () => {
    expect(parseMounts(MOUNTS)).toEqual(["/", "/data", "/mnt/my disk"]);
  });

  test("keeps real partitions and mapper volumes only, one entry per source device", () => {
    const text = [
      "/dev/mapper/vg0-root / ext4 rw 0 0",
      "/dev/loop12 /snap/firefox/123 squashfs ro 0 0",
      "overlay /var/lib/docker/overlay2/abc/merged overlay rw 0 0",
      "nas:/share /mnt/nas nfs rw 0 0",
      "sshfs#user@host:/data /mnt/remote fuse.sshfs rw 0 0",
      "/dev/nvme0n1p2 /boot ext2 rw 0 0",
      "/dev/nvme0n1p2 /boot/efi vfat rw 0 0",
      "/dev/sdb1 /mnt/bind ext4 rw 0 0",
      "/dev/sdb1 /mnt/bind-again ext4 rw 0 0",
      "/dev/mapper/cryptdata /data xfs rw 0 0",
    ].join("\n");
    expect(parseMounts(text)).toEqual(["/", "/boot", "/mnt/bind", "/data"]);
  });
});

describe("createDiskCollector", () => {
  test("first tick omits throughput; second tick reports counter deltas per second", async () => {
    let now = 1_000_000;
    const frames = [
      [diskstatsLine("sda", 2048, 1024)].join("\n"),
      [diskstatsLine("sda", 2048 + 20_480, 1024 + 10_240)].join("\n"),
    ];
    let index = 0;
    const collect = createDiskCollector({
      readDiskstats: async () => frames[index++]!,
      readMounts: async () => MOUNTS,
      statfs: async () => ({ bsize: 4096, blocks: 1000, bfree: 250 }),
      now: () => now,
    });

    const first = await collect();
    if (!first.available) throw new Error("expected available disk");
    expect(first).not.toHaveProperty("readBytesPerSecond");
    expect(first.mounts).toEqual([
      { mountPoint: "/", totalBytes: 4_096_000, freeBytes: 1_024_000 },
      { mountPoint: "/data", totalBytes: 4_096_000, freeBytes: 1_024_000 },
      { mountPoint: "/mnt/my disk", totalBytes: 4_096_000, freeBytes: 1_024_000 },
    ]);
    expect(first.mountsTruncated).toBe(false);

    now += 10_000;
    const second = await collect();
    if (!second.available) throw new Error("expected available disk");
    // 20_480 sectors read = 10 MiB over 10 s; 10_240 written = 5 MiB over 10 s.
    expect(second.readBytesPerSecond).toBe(1_048_576);
    expect(second.writeBytesPerSecond).toBe(524_288);
  });

  test("mount list is capped with the truncation flag, and a failing statfs skips one mount", async () => {
    const mountPoints = Array.from(
      { length: WORKER_MACHINE_METRICS_MAX_MOUNTS + 4 },
      (_unused, index) => `/mnt${index}`,
    );
    const mountsText = mountPoints
      .map((mountPoint, index) => `/dev/sda${index + 1} ${mountPoint} ext4 rw 0 0`)
      .join("\n");
    const collect = createDiskCollector({
      readDiskstats: async () => null,
      readMounts: async () => mountsText,
      statfs: async (mountPoint) => {
        if (mountPoint === "/mnt0") throw new Error("gone");
        return { bsize: 1024, blocks: 10, bfree: 5 };
      },
      now: () => 0,
    });
    const result = await collect();
    if (!result.available) throw new Error("expected available disk");
    // 36 candidates, one statfs failure skipped: 35 successes capped to the bound.
    expect(result.mounts).toHaveLength(WORKER_MACHINE_METRICS_MAX_MOUNTS);
    expect(result.mounts.map((mount) => mount.mountPoint)).not.toContain("/mnt0");
    expect(result.mountsTruncated).toBe(true);
  });

  test("no counters and no readable mounts falls back to the root mount only", async () => {
    const collect = createDiskCollector({
      readDiskstats: async () => null,
      readMounts: async () => null,
      statfs: async (mountPoint) => {
        if (mountPoint !== "/") throw new Error("unexpected mount");
        return { bsize: 4096, blocks: 100, bfree: 40 };
      },
      now: () => 0,
    });
    await expect(collect()).resolves.toEqual({
      available: true,
      mounts: [{ mountPoint: "/", totalBytes: 409_600, freeBytes: 163_840 }],
      mountsTruncated: false,
    });
  });

  test("no counters and a failing root statfs is unavailable, never zero-filled", async () => {
    const collect = createDiskCollector({
      readDiskstats: async () => null,
      readMounts: async () => null,
      statfs: async () => {
        throw new Error("gone");
      },
      now: () => 0,
    });
    await expect(collect()).resolves.toEqual({ available: false });
  });
});
