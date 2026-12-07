import { describe, expect, test } from "vitest";
import { createMemoryCollector, parseMeminfo } from "./memory.js";

const KIB = 1024;

describe("parseMeminfo", () => {
  test("parses MemTotal and MemAvailable from kB to bytes", () => {
    expect(
      parseMeminfo(
        "MemTotal:       16384000 kB\nMemFree:         1000 kB\nMemAvailable:   8192000 kB\n",
      ),
    ).toEqual({
      totalBytes: 16384000 * KIB,
      availableBytes: 8192000 * KIB,
    });
  });

  test("missing fields stay absent", () => {
    expect(parseMeminfo("MemFree: 1000 kB\n")).toEqual({});
    expect(parseMeminfo("")).toEqual({});
  });
});

describe("createMemoryCollector", () => {
  test("uses MemAvailable so used excludes reclaimable cache", async () => {
    const collect = createMemoryCollector({
      totalBytes: () => 999,
      freeBytes: () => 111,
      readMeminfo: async () => "MemTotal: 16384 kB\nMemAvailable: 4096 kB\n",
    });
    await expect(collect()).resolves.toEqual({
      available: true,
      totalBytes: 16384 * KIB,
      usedBytes: 12288 * KIB,
      availableBytes: 4096 * KIB,
    });
  });

  test("falls back to OS totals without MemAvailable and omits availableBytes", async () => {
    const collect = createMemoryCollector({
      totalBytes: () => 10_000,
      freeBytes: () => 4_000,
      readMeminfo: async () => null,
    });
    await expect(collect()).resolves.toEqual({
      available: true,
      totalBytes: 10_000,
      usedBytes: 6_000,
    });
  });

  test("no total RAM is unavailable, never zero-filled", async () => {
    const collect = createMemoryCollector({
      totalBytes: () => 0,
      freeBytes: () => 0,
      readMeminfo: async () => null,
    });
    await expect(collect()).resolves.toEqual({ available: false });
  });
});
