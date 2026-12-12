import { describe, expect, test, vi } from "vitest";
import { WORKER_MACHINE_METRICS_MAX_GPUS } from "contracts/worker/metrics";
import {
  amdGpuDeviceFromFiles,
  createGpuCollector,
  parseNvidiaSmiCsv,
  parseRocmSmiProductNames,
} from "./gpu.js";

const MIB = 1024 * 1024;

describe("parseNvidiaSmiCsv", () => {
  test("parses devices, converts MiB to bytes, and omits N/A fields", () => {
    const text = [
      "0, NVIDIA GeForce RTX 4090, 42, 8192, 24576, 61, 210.5",
      "1, NVIDIA A100-PCIE-40GB, N/A, N/A, 40960, N/A, N/A",
      "",
    ].join("\n");
    expect(parseNvidiaSmiCsv(text)).toEqual([
      {
        index: 0,
        vendor: "NVIDIA",
        model: "NVIDIA GeForce RTX 4090",
        utilizationPercent: 42,
        vramUsedBytes: 8192 * MIB,
        vramTotalBytes: 24576 * MIB,
        temperatureCelsius: 61,
        powerWatts: 210.5,
      },
      {
        index: 1,
        vendor: "NVIDIA",
        model: "NVIDIA A100-PCIE-40GB",
        vramTotalBytes: 40960 * MIB,
      },
    ]);
  });

  test("malformed and out-of-range fields are omitted, bad lines skipped", () => {
    expect(parseNvidiaSmiCsv("garbage\n0, Model, 999, -1, N/A, 999, -3\n")).toEqual([
      { index: 0, vendor: "NVIDIA", model: "Model" },
    ]);
    // A non-numeric index skips the line entirely.
    expect(parseNvidiaSmiCsv("x, Model, 999, -1, N/A, 999, -3\n")).toEqual([]);
  });
});

describe("amdGpuDeviceFromFiles", () => {
  test("converts sysfs units and reports AMD, never the PCI hex vendor id", () => {
    expect(
      amdGpuDeviceFromFiles(0, {
        vendor: "0x1002\n",
        vramTotalBytes: "17179869184\n",
        vramUsedBytes: "2147483648\n",
        busyPercent: "37\n",
        temperatureMillidegrees: "55000\n",
        powerMicrowatts: "120000000\n",
      }),
    ).toEqual({
      index: 0,
      vendor: "AMD",
      utilizationPercent: 37,
      vramUsedBytes: 2147483648,
      vramTotalBytes: 17179869184,
      temperatureCelsius: 55,
      powerWatts: 120,
    });
  });

  test("a non-AMD vendor and an empty card are not devices", () => {
    expect(amdGpuDeviceFromFiles(1, { vendor: "0x8086", vramTotalBytes: "1024" })).toBeUndefined();
    expect(amdGpuDeviceFromFiles(2, {})).toBeUndefined();
  });
});

describe("parseRocmSmiProductNames", () => {
  test("reads marketing names by device id and index from recorded rocm-smi output", () => {
    const text = [
      "GPU[0]\t\t: Device Name:\t\tAMD Radeon RX 9060 XT",
      "GPU[0]\t\t: Device ID:\t\t0x7590",
      "GPU[0]\t\t: Card Model:\t\t0x7590",
      "GPU[1]\t\t: Device Name:\t\t0x744c",
      "GPU[1]\t\t: Device ID:\t\t0x744C",
    ].join("\n");
    const names = parseRocmSmiProductNames(text);
    expect(names.byDeviceId.get("0x7590")).toBe("AMD Radeon RX 9060 XT");
    expect(names.byIndex.get(0)).toBe("AMD Radeon RX 9060 XT");
    // A hex id reported as a name is not a name.
    expect(names.byIndex.get(1)).toBeUndefined();
    expect(names.byDeviceId.get("0x744c")).toBeUndefined();
  });
});

describe("createGpuCollector", () => {
  test("uses nvidia-smi argv when present and caps devices", async () => {
    const run = vi.fn(async () => ({
      stdout: Array.from(
        { length: WORKER_MACHINE_METRICS_MAX_GPUS + 2 },
        (_unused, index) => `${index}, GPU ${index}, 10, 100, 1000, 40, 50`,
      ).join("\n"),
      stderr: "",
      exitCode: 0,
    }));
    const collect = createGpuCollector({
      which: (name) => (name === "nvidia-smi" ? "/usr/bin/nvidia-smi" : null),
      process: { run },
      readdir: async () => {
        throw new Error("sysfs must not be probed after nvidia-smi");
      },
      readFile: async () => {
        throw new Error("unreachable");
      },
    });
    const result = await collect();
    if (!result.available) throw new Error("expected available gpu");
    expect(result.devices).toHaveLength(WORKER_MACHINE_METRICS_MAX_GPUS);
    expect(run).toHaveBeenCalledWith(
      "/usr/bin/nvidia-smi",
      [
        "--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw",
        "--format=csv,noheader,nounits",
      ],
      expect.objectContaining({ timeoutMs: expect.any(Number) }),
    );
  });

  test("falls back to amdgpu sysfs when nvidia-smi is absent", async () => {
    const files: Record<string, string> = {
      "/sys/class/drm/card0/device/vendor": "0x1002\n",
      "/sys/class/drm/card0/device/mem_info_vram_total": "8589934592\n",
      "/sys/class/drm/card0/device/mem_info_vram_used": "1073741824\n",
      "/sys/class/drm/card0/device/gpu_busy_percent": "12\n",
      "/sys/class/drm/card0/device/hwmon/hwmon3/temp1_input": "48000\n",
      "/sys/class/drm/card0/device/hwmon/hwmon3/power1_average": "45000000\n",
    };
    const collect = createGpuCollector({
      which: () => null,
      readdir: async (path) => {
        if (path === "/sys/class/drm") return ["card0", "renderD128", "card0-DP-1"];
        if (path === "/sys/class/drm/card0/device/hwmon") return ["hwmon3"];
        throw new Error(`unexpected readdir ${path}`);
      },
      readFile: async (path) => {
        const value = files[path];
        if (value === undefined) throw new Error(`missing ${path}`);
        return value;
      },
    });
    await expect(collect()).resolves.toEqual({
      available: true,
      devices: [
        {
          index: 0,
          vendor: "AMD",
          utilizationPercent: 12,
          vramUsedBytes: 1073741824,
          vramTotalBytes: 8589934592,
          temperatureCelsius: 48,
          powerWatts: 45,
        },
      ],
    });
  });

  test("names an AMD card from rocm-smi by device id and caches the lookup", async () => {
    const run = vi.fn(async () => ({
      stdout: [
        "GPU[0]\t\t: Device Name:\t\tAMD Radeon RX 9060 XT",
        "GPU[0]\t\t: Device ID:\t\t0x7590",
      ].join("\n"),
      stderr: "",
      exitCode: 0,
    }));
    const files: Record<string, string> = {
      "/sys/class/drm/card0/device/vendor": "0x1002\n",
      "/sys/class/drm/card0/device/device": "0x7590\n",
      "/sys/class/drm/card0/device/mem_info_vram_total": "17179869184\n",
      "/sys/class/drm/card0/device/mem_info_vram_used": "2147483648\n",
      "/sys/class/drm/card0/device/gpu_busy_percent": "37\n",
    };
    const collect = createGpuCollector({
      which: (name) => (name === "rocm-smi" ? "/opt/rocm/bin/rocm-smi" : null),
      process: { run },
      readdir: async (path) => {
        if (path === "/sys/class/drm") return ["card0"];
        throw new Error(`unexpected readdir ${path}`);
      },
      readFile: async (path) => {
        const value = files[path];
        if (value === undefined) throw new Error(`missing ${path}`);
        return value;
      },
    });
    const expected = {
      available: true,
      devices: [
        {
          index: 0,
          vendor: "AMD",
          model: "AMD Radeon RX 9060 XT",
          utilizationPercent: 37,
          vramUsedBytes: 2147483648,
          vramTotalBytes: 17179869184,
        },
      ],
    };
    await expect(collect()).resolves.toEqual(expected);
    await expect(collect()).resolves.toEqual(expected);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith("/opt/rocm/bin/rocm-smi", ["--showproductname", "--showid"], {
      signal: undefined,
      timeoutMs: expect.any(Number),
    });
  });

  test("no tooling and no sysfs devices is unavailable", async () => {
    const collect = createGpuCollector({
      which: () => null,
      readdir: async () => {
        throw new Error("no drm");
      },
      readFile: async () => {
        throw new Error("unreachable");
      },
    });
    await expect(collect()).resolves.toEqual({ available: false });

    const emptySysfs = createGpuCollector({
      which: () => "/usr/bin/nvidia-smi",
      process: {
        run: async () => ({ stdout: "", stderr: "", exitCode: 1 }),
      },
      readdir: async () => [],
      readFile: async () => {
        throw new Error("unreachable");
      },
    });
    await expect(emptySysfs()).resolves.toEqual({ available: false });
  });
});
