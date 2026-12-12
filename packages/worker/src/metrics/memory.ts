import { readFile } from "node:fs/promises";
import { freemem, totalmem } from "node:os";
import type { MachineMetricMemory } from "contracts/worker/metrics";

/** Injected memory sources; each is replaceable in tests without touching the host. */
export interface MemorySources {
  /** Total RAM in bytes (OS total). */
  totalBytes?: () => number;
  /** Free RAM in bytes (OS free figure, used only when no refined value exists). */
  freeBytes?: () => number;
  /** `/proc/meminfo` text on Linux, or `null` where the platform has none. */
  readMeminfo?: () => Promise<string | null>;
}

/** The RAM figures `/proc/meminfo` refinement can supply, in bytes. */
export interface MeminfoFacts {
  totalBytes?: number;
  availableBytes?: number;
}

/**
 * Parse `MemTotal`/`MemAvailable` (kB units) from `/proc/meminfo` text. Absent or malformed
 * values stay absent — they are never replaced with a fabricated figure.
 */
export function parseMeminfo(text: string): MeminfoFacts {
  const facts: MeminfoFacts = {};
  for (const line of text.split("\n")) {
    const match = /^(MemTotal|MemAvailable):\s+(\d+)(?:\s+kB)?\s*$/.exec(line.trim());
    if (!match) continue;
    const bytes = Number(match[2]) * 1024;
    if (!Number.isFinite(bytes) || bytes < 0) continue;
    if (match[1] === "MemTotal") facts.totalBytes = bytes;
    else facts.availableBytes = bytes;
  }
  return facts;
}

async function readHostMeminfo(): Promise<string | null> {
  if (process.platform !== "linux") return null;
  try {
    return await readFile("/proc/meminfo", "utf8");
  } catch {
    return null;
  }
}

/**
 * Create the RAM collector: OS totals, refined on Linux by `/proc/meminfo` so `usedBytes` is
 * `total − MemAvailable` when that figure exists (reclaimable cache is not counted as used).
 * Without `MemAvailable` the OS free figure backs `usedBytes` and `availableBytes` stays absent.
 * A host reporting no total RAM is `{ available: false }`, never zero-filled.
 */
export function createMemoryCollector(sources: MemorySources = {}) {
  const totalBytes = sources.totalBytes ?? totalmem;
  const freeBytes = sources.freeBytes ?? freemem;
  const readMeminfo = sources.readMeminfo ?? readHostMeminfo;

  return async (): Promise<MachineMetricMemory> => {
    const meminfoText = await readMeminfo();
    const facts = meminfoText === null ? {} : parseMeminfo(meminfoText);
    const total = facts.totalBytes ?? totalBytes();
    if (!Number.isFinite(total) || total <= 0) return { available: false };

    if (facts.availableBytes !== undefined) {
      const available = Math.min(facts.availableBytes, total);
      return {
        available: true,
        totalBytes: Math.floor(total),
        usedBytes: Math.floor(total - available),
        availableBytes: Math.floor(available),
      };
    }

    const free = freeBytes();
    if (!Number.isFinite(free) || free < 0) return { available: false };
    return {
      available: true,
      totalBytes: Math.floor(total),
      usedBytes: Math.floor(Math.max(0, total - Math.min(free, total))),
    };
  };
}
