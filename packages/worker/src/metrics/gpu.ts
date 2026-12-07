import { readdir, readFile } from "node:fs/promises";
import {
  WORKER_MACHINE_METRICS_MAX_GPUS,
  type MachineMetricGpu,
  type MachineMetricGpuDevice,
} from "contracts/worker/metrics";
import { defaultProcessRunner, defaultWhich } from "local-ai/defaults";
import type { ProcessRunner } from "local-ai/types";

/** Root of the DRM device tree the AMD sysfs probe reads. */
const DRM_SYSFS_ROOT = "/sys/class/drm";
/** Bounded wait for one vendor probe inside a tick; the sampler deadline still rules the tick. */
const NVIDIA_PROBE_TIMEOUT_MS = 2_500;
/** MiB as `nvidia-smi --format=csv,noheader,nounits` reports memory. */
const MIB_BYTES = 1024 * 1024;

/** Injected GPU probe sources; each is replaceable in tests without host tooling. */
export interface GpuSources {
  /** PATH lookup for `nvidia-smi`; defaults to the local-ai package's `which`. */
  which?: (name: string) => string | null;
  /** argv process runner; defaults to the local-ai package's `execFile` runner. */
  process?: ProcessRunner;
  /** Directory listing seam for the DRM sysfs root and hwmon fallbacks. */
  readdir?: (path: string) => Promise<string[]>;
  /** Text file seam for sysfs attributes. */
  readFile?: (path: string) => Promise<string>;
}

/**
 * Parse `nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw --format=csv,noheader,nounits`
 * output. Memory arrives in MiB and is converted to bytes; `N/A` (and empty) fields are omitted,
 * never zero-filled. Vendor/model strings are as reported, trimmed and defensively truncated to
 * the contract caps; out-of-range numbers are omitted rather than clamped into a measurement.
 */
export function parseNvidiaSmiCsv(text: string): MachineMetricGpuDevice[] {
  const devices: MachineMetricGpuDevice[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const fields = line.split(",").map((field) => field.trim());
    if (fields.length < 7) continue;
    // A model name containing a comma would push fields right: index leads, the last five
    // columns are fixed, everything between is the name.
    const index = parseIndex(fields[0]);
    if (index === undefined) continue;
    const tail = fields.slice(-5);
    const name = fields.slice(1, -5).join(", ").trim();
    const device: MachineMetricGpuDevice = { index, vendor: "NVIDIA" };
    if (name) device.model = name.slice(0, 128);
    const utilization = boundedNumber(parseGpuNumber(tail[0]), 0, 100);
    if (utilization !== undefined) device.utilizationPercent = utilization;
    const memoryUsedMiB = parseGpuNumber(tail[1]);
    if (memoryUsedMiB !== undefined && memoryUsedMiB >= 0) {
      device.vramUsedBytes = Math.round(memoryUsedMiB * MIB_BYTES);
    }
    const memoryTotalMiB = parseGpuNumber(tail[2]);
    if (memoryTotalMiB !== undefined && memoryTotalMiB >= 0) {
      device.vramTotalBytes = Math.round(memoryTotalMiB * MIB_BYTES);
    }
    const temperature = boundedNumber(parseGpuNumber(tail[3]), 0, 200);
    if (temperature !== undefined) device.temperatureCelsius = temperature;
    const power = boundedNumber(parseGpuNumber(tail[4]), 0, 100_000);
    if (power !== undefined) device.powerWatts = power;
    devices.push(device);
  }
  return devices;
}

/**
 * Build one AMD device from its sysfs attribute texts (any may be missing). Temperatures arrive
 * in millidegrees and power in microwatts and are converted; percentages and temperatures out of
 * contract range are omitted. Returns `undefined` for a card that reports nothing AMD-like, so
 * phantom DRM entries never surface as measured devices.
 */
export function amdGpuDeviceFromFiles(
  index: number,
  files: {
    vendor?: string;
    model?: string;
    vramTotalBytes?: string;
    vramUsedBytes?: string;
    busyPercent?: string;
    temperatureMillidegrees?: string;
    powerMicrowatts?: string;
  },
): MachineMetricGpuDevice | undefined {
  const vendor = files.vendor?.trim();
  // amdgpu reports PCI vendor 0x1002. A present non-AMD vendor is another device entirely;
  // a missing vendor file is tolerated when the amdgpu-only files below are present.
  if (vendor && vendor.toLowerCase() !== "0x1002") return undefined;
  const vramTotal = parseNonnegativeInt(files.vramTotalBytes);
  const vramUsed = parseNonnegativeInt(files.vramUsedBytes);
  const busy = boundedNumber(parseGpuNumber(files.busyPercent), 0, 100);
  const temperatureRaw = parseGpuNumber(files.temperatureMillidegrees);
  const powerRaw = parseGpuNumber(files.powerMicrowatts);
  const model = files.model?.trim();
  const hasAmdEvidence =
    vendor?.toLowerCase() === "0x1002" ||
    vramTotal !== undefined ||
    vramUsed !== undefined ||
    busy !== undefined;
  if (!hasAmdEvidence) return undefined;

  const device: MachineMetricGpuDevice = { index };
  if (vendor) device.vendor = vendor.slice(0, 64);
  if (model) device.model = model.slice(0, 128);
  if (busy !== undefined) device.utilizationPercent = busy;
  if (vramUsed !== undefined) device.vramUsedBytes = vramUsed;
  if (vramTotal !== undefined) device.vramTotalBytes = vramTotal;
  if (temperatureRaw !== undefined) {
    const celsius = boundedNumber(temperatureRaw / 1000, 0, 200);
    if (celsius !== undefined) device.temperatureCelsius = celsius;
  }
  if (powerRaw !== undefined) {
    const watts = boundedNumber(powerRaw / 1_000_000, 0, 100_000);
    if (watts !== undefined) device.powerWatts = watts;
  }
  return device;
}

function boundedNumber(
  value: number | undefined,
  minimum: number,
  maximum: number,
): number | undefined {
  return value !== undefined && value >= minimum && value <= maximum ? value : undefined;
}

function parseIndex(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function parseGpuNumber(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.toUpperCase() === "N/A" || trimmed === "[N/A]") return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseNonnegativeInt(value: string | undefined): number | undefined {
  const parsed = parseGpuNumber(value);
  return parsed !== undefined && Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

/**
 * Create the GPU collector, probing only what the host already has and installing nothing:
 * `nvidia-smi` in query mode when present on PATH, else the amdgpu sysfs tree. No tooling or no
 * devices is `{ available: false }`; `signal` aborts an in-flight probe when the sampler's
 * per-tick deadline fires. Devices are capped at `WORKER_MACHINE_METRICS_MAX_GPUS`.
 */
export function createGpuCollector(sources: GpuSources = {}) {
  const which = sources.which ?? defaultWhich;
  const processRunner = sources.process ?? defaultProcessRunner;
  const readdirOf = sources.readdir ?? ((path: string) => readdir(path));
  const readFileOf = sources.readFile ?? ((path: string) => readFile(path, "utf8"));

  async function readOptional(path: string): Promise<string | undefined> {
    try {
      return await readFileOf(path);
    } catch {
      return undefined;
    }
  }

  async function readHwmonValue(deviceDir: string, file: string): Promise<string | undefined> {
    const direct = await readOptional(`${deviceDir}/${file}`);
    if (direct !== undefined) return direct;
    let entries: string[];
    try {
      entries = await readdirOf(`${deviceDir}/hwmon`);
    } catch {
      return undefined;
    }
    for (const entry of entries.sort()) {
      const value = await readOptional(`${deviceDir}/hwmon/${entry}/${file}`);
      if (value !== undefined) return value;
    }
    return undefined;
  }

  return async (signal?: AbortSignal): Promise<MachineMetricGpu> => {
    const nvidiaSmi = which("nvidia-smi");
    if (nvidiaSmi) {
      try {
        const result = await processRunner.run(
          nvidiaSmi,
          [
            "--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw",
            "--format=csv,noheader,nounits",
          ],
          { signal, timeoutMs: NVIDIA_PROBE_TIMEOUT_MS },
        );
        if (result.exitCode === 0) {
          const devices = parseNvidiaSmiCsv(result.stdout).slice(
            0,
            WORKER_MACHINE_METRICS_MAX_GPUS,
          );
          if (devices.length > 0) return { available: true, devices };
        }
      } catch {
        // Fall through to the sysfs probe: a broken vendor tool is not the whole section.
      }
    }

    let cards: string[];
    try {
      cards = await readdirOf(DRM_SYSFS_ROOT);
    } catch {
      return { available: false };
    }
    const cardIndexes = cards
      .flatMap((entry) => {
        const match = /^card(\d+)$/.exec(entry);
        return match ? [Number(match[1])] : [];
      })
      .sort((a, b) => a - b);

    const devices: MachineMetricGpuDevice[] = [];
    for (const index of cardIndexes) {
      const deviceDir = `${DRM_SYSFS_ROOT}/card${index}/device`;
      // Kernel layouts disagree on whether busy percent lives under `device/` or the card
      // directory; either reported value is a measurement, so try the card path second.
      const busyPercent =
        (await readOptional(`${deviceDir}/gpu_busy_percent`)) ??
        (await readOptional(`${DRM_SYSFS_ROOT}/card${index}/gpu_busy_percent`));
      const device = amdGpuDeviceFromFiles(index, {
        vendor: await readOptional(`${deviceDir}/vendor`),
        model: await readOptional(`${deviceDir}/product_name`),
        vramTotalBytes: await readOptional(`${deviceDir}/mem_info_vram_total`),
        vramUsedBytes: await readOptional(`${deviceDir}/mem_info_vram_used`),
        busyPercent,
        temperatureMillidegrees: await readHwmonValue(deviceDir, "temp1_input"),
        powerMicrowatts: await readHwmonValue(deviceDir, "power1_average"),
      });
      if (device) devices.push(device);
      if (devices.length >= WORKER_MACHINE_METRICS_MAX_GPUS) break;
    }
    return devices.length > 0 ? { available: true, devices } : { available: false };
  };
}
