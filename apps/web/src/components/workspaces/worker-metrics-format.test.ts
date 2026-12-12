import { describe, expect, test } from "bun:test";
import { machineMetricBand, type MachineMetricSnapshot } from "contracts/worker/metrics";

import {
  cpuSummary,
  diskSummary,
  displayMounts,
  formatBytes,
  formatPercent,
  gpuDeviceSummary,
  gpuDeviceTitle,
  highLoadSummary,
  memorySummary,
  reportedLabel,
} from "./worker-metrics-format";

const now = 1_700_000_000_000;

const gpuDevice = {
  index: 0,
  vendor: "NVIDIA",
  model: "Test GPU",
  utilizationPercent: 55,
  vramUsedBytes: 3 * 1024,
  vramTotalBytes: 8 * 1024,
  temperatureCelsius: 61.4,
  powerWatts: 120.6,
};

function snapshot(overrides: Partial<MachineMetricSnapshot> = {}): MachineMetricSnapshot {
  return {
    workerId: "worker-1",
    observedAt: now,
    cpu: {
      available: true,
      utilizationPercent: 42,
      perCorePercent: [10, 20],
      coresTotal: 2,
      coresTruncated: false,
    },
    memory: {
      available: true,
      totalBytes: 16 * 1024,
      usedBytes: 6 * 1024,
      availableBytes: 9 * 1024,
    },
    disk: {
      available: true,
      readBytesPerSecond: 1536,
      writeBytesPerSecond: 2048,
      mounts: [{ mountPoint: "/", totalBytes: 100 * 1024, freeBytes: 40 * 1024 }],
      mountsTruncated: false,
    },
    gpu: {
      available: true,
      devices: [gpuDevice],
    },
    ...overrides,
  };
}

describe("worker-metrics-format", () => {
  test("formatBytes uses binary units and keeps small values exact", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KiB");
    expect(formatBytes(16 * 1024 ** 3)).toBe("16 GiB");
    expect(formatBytes(6 * 1024 ** 3 + 512 * 1024 ** 2)).toBe("6.5 GiB");
  });

  test("formatPercent drops false precision", () => {
    expect(formatPercent(42)).toBe("42%");
    expect(formatPercent(42.5)).toBe("42.5%");
  });

  test("reportedLabel distinguishes missing, fresh and stale snapshots", () => {
    expect(reportedLabel(null, now, true)).toBe("No machine metrics yet");
    expect(reportedLabel(now - 30_000, now, false)).toBe("Reported just now");
    expect(reportedLabel(now - 5 * 60_000, now, true)).toBe("Last reported 5m ago");
  });

  test("summaries format measured sections and omit unmeasured fields", () => {
    const measured = snapshot();
    expect(cpuSummary(measured)).toBe("42% · 2 cores");
    expect(memorySummary(measured)).toBe("6 KiB of 16 KiB used · 9 KiB available");
    expect(diskSummary(measured)).toBe("Read 1.5 KiB/s · Write 2 KiB/s");
    expect(gpuDeviceTitle(gpuDevice)).toBe("GPU 0: Test GPU");
    expect(gpuDeviceSummary(gpuDevice)).toBe("3 KiB of 8 KiB VRAM · 55% utilized · 61°C · 121 W");
  });

  test("unavailable sections format to null, never zero", () => {
    const headless = snapshot({
      cpu: { available: false },
      memory: { available: false },
      disk: { available: false },
      gpu: { available: false },
    });
    expect(cpuSummary(headless)).toBeNull();
    expect(memorySummary(headless)).toBeNull();
    expect(diskSummary(headless)).toBeNull();
  });

  test("first-tick snapshot says no reading yet instead of inventing a rate", () => {
    const first = snapshot({
      cpu: {
        available: true,
        perCorePercent: [],
        coresTotal: 8,
        coresTruncated: false,
      },
      disk: {
        available: true,
        mounts: [],
        mountsTruncated: false,
      },
    });
    expect(cpuSummary(first)).toBe("8 cores · no utilization reading yet");
    expect(diskSummary(first)).toBe("No throughput reading yet");
  });

  test("truncated cores are called out", () => {
    const many = snapshot({
      cpu: {
        available: true,
        utilizationPercent: 10,
        perCorePercent: Array.from({ length: 256 }, () => 1),
        coresTotal: 512,
        coresTruncated: true,
      },
    });
    expect(cpuSummary(many)).toBe("10% · 512 cores · first 256 shown");
  });

  test("gpu device without model falls back to vendor and index, never a hex PCI id", () => {
    expect(gpuDeviceTitle({ index: 1, vendor: "AMD" })).toBe("GPU 1: AMD");
    expect(gpuDeviceTitle({ index: 2 })).toBe("GPU 2");
    expect(gpuDeviceTitle({ index: 0, vendor: "0x1002" })).toBe("GPU 0");
    expect(gpuDeviceTitle({ index: 0, vendor: "Advanced Micro Devices, Inc. [AMD/ATI]" })).toBe(
      "GPU 0: AMD",
    );
    expect(gpuDeviceSummary({ index: 0 })).toBe("No figures reported");
  });

  test("machineMetricBand switches at the 80/90 bounds", () => {
    expect(machineMetricBand(0)).toBe("normal");
    expect(machineMetricBand(79.9)).toBe("normal");
    expect(machineMetricBand(80)).toBe("elevated");
    expect(machineMetricBand(89.9)).toBe("elevated");
    expect(machineMetricBand(90)).toBe("critical");
    expect(machineMetricBand(100)).toBe("critical");
  });

  test("displayMounts collapses one filesystem seen at several paths to its shortest path", () => {
    const mounts = [
      { mountPoint: "/var/lib/docker", totalBytes: 100, freeBytes: 40 },
      { mountPoint: "/", totalBytes: 100, freeBytes: 40 },
      { mountPoint: "/data", totalBytes: 200, freeBytes: 50 },
      { mountPoint: "/data/bind", totalBytes: 200, freeBytes: 50 },
    ];
    expect(displayMounts(mounts).map((mount) => mount.mountPoint)).toEqual(["/", "/data"]);
  });

  test("highLoadSummary names only resources at or above the critical band", () => {
    expect(highLoadSummary(snapshot())).toBeNull();
    const hot = snapshot({
      cpu: {
        available: true,
        utilizationPercent: 96,
        perCorePercent: [96],
        coresTotal: 1,
        coresTruncated: false,
      },
      memory: { available: true, totalBytes: 100, usedBytes: 91 },
    });
    expect(highLoadSummary(hot)).toBe("CPU 96% · Memory 91%");
    const elevated = snapshot({
      cpu: {
        available: true,
        utilizationPercent: 85,
        perCorePercent: [85],
        coresTotal: 1,
        coresTruncated: false,
      },
    });
    expect(highLoadSummary(elevated)).toBeNull();
  });
});
