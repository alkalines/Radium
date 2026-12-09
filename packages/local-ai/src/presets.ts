import type { DockerGpuVendor } from "./engines/docker.js";
import type { CustomImageDeclaration } from "./types.js";

/*
 * Built-in serving presets (amendment task 6.5): known model-specific recipes kept in code so
 * adding one is a single registry entry plus a test that renders its launch argv — deliberately
 * no settings-UI form. A preset is a custom-image declaration plus what the generic declaration
 * cannot say: a display label, the model reference its argv substitutes, and the estimate
 * evidence (weights bytes, trained maximum, KV facts) the per-model VRAM estimate needs before
 * anything is resolved or pulled. Machine-local declarations and profile declarations override
 * a preset with the same id (see the custom adapter's layering).
 */

/** GPU vendor a preset recipe can require; `unknown` detection never matches a requirement. */
export type PresetGpuVendor = Exclude<DockerGpuVendor, "unknown">;

/** Per-vendor recipe substitution: the image (and optionally its GPU flags) for one vendor. */
export interface PresetVendorVariant {
  image: string;
  gpuFlags?: string[];
}

/** One built-in serving recipe. `argv` tokens may contain `{model}` and `{context}` substitutions. */
export interface ModelPreset extends CustomImageDeclaration {
  /** What this recipe is, for CLI/catalogue text; never rendered as a model fact. */
  description: string;
  /**
   * GPU vendor the base recipe image runs on. A host detected as another vendor needs a
   * matching entry in `vendorVariants` below; without one the launch fails unsupported
   * before any container exists, because flag mechanics cannot give a CUDA image an AMD
   * device (or the reverse).
   */
  gpuVendor?: PresetGpuVendor;
  /** Per-vendor substitutions, resolved against the detected vendor at start/install time. */
  vendorVariants?: Partial<Record<PresetGpuVendor, PresetVendorVariant>>;
}

/** How one preset resolves on one detected vendor: image/flags to use, or `blocked`. */
export interface PresetLaunch {
  image: string;
  gpuFlags?: string[];
  /** The detected vendor is known, differs from the recipe's, and has no variant here. */
  blocked: boolean;
}

/**
 * Resolve a preset recipe for a detected GPU vendor. A variant for the detected vendor wins;
 * a known mismatch against `gpuVendor` with no variant is `blocked` (the caller fails the
 * operation unsupported before launching); `unknown` detection never blocks and keeps the
 * base recipe — hosts whose GPUs the collector cannot measure stay on the declared path.
 */
export function presetLaunchForVendor(preset: ModelPreset, vendor: DockerGpuVendor): PresetLaunch {
  const variant = vendor === "unknown" ? undefined : preset.vendorVariants?.[vendor];
  if (variant !== undefined) {
    return {
      image: variant.image,
      gpuFlags: variant.gpuFlags ?? preset.gpuFlags,
      blocked: false,
    };
  }
  return {
    image: preset.image,
    gpuFlags: preset.gpuFlags,
    blocked: preset.gpuVendor !== undefined && vendor !== "unknown" && vendor !== preset.gpuVendor,
  };
}

/**
 * Baidu Unlimited-OCR on its dedicated vLLM image. The image entrypoint is `vllm serve`, so the
 * argv starts at the model argument; `--trust-remote-code` and the no-repeat-ngram logits
 * processor are required by the model card's serving recipe (without them output is empty or
 * degenerates), and prefix caching stays off because OCR requests do not benefit from it.
 * Weights bytes are the BF16 parameter count (3,336,106,240) at two bytes each, the trained
 * maximum is the config's `max_position_embeddings`, and the KV facts are the language model's
 * 12 layers / 10 KV heads / 128 head dim from the same config. The endpoint speaks the
 * OpenAI-compatible shape, but the declared capability is OCR only: it is not a chat model.
 */
export const UNLIMITED_OCR_PRESET: ModelPreset = {
  id: "unlimited-ocr",
  label: "baidu/Unlimited-OCR (NVIDIA Only)",
  description:
    "Baidu Unlimited-OCR document parsing (OCR) on the dedicated vLLM image; needs an NVIDIA GPU, ~8 GiB VRAM at BF16.",
  image: "vllm/vllm-openai:unlimited-ocr",
  // The dedicated image is a CUDA build; there is no ROCm variant of it, so AMD/Intel hosts
  // fail the load unsupported up front instead of starting a container that finds no device.
  gpuVendor: "nvidia",
  argv: [
    "{model}",
    "--trust-remote-code",
    "--logits_processors",
    "vllm.model_executor.models.unlimited_ocr:NGramPerReqLogitsProcessor",
    "--no-enable-prefix-caching",
    "--mm-processor-cache-gb",
    "0",
    "--max-model-len",
    "{context}",
  ],
  port: 8010,
  containerPort: 8000,
  gpuFlags: ["--gpus=all"],
  mounts: [],
  healthPath: "/health",
  metricsPath: "/metrics",
  capabilities: ["ocr"],
  envNames: [],
  endpointKind: "openai-compatible",
  endpointPath: "/v1",
  reference: "baidu/Unlimited-OCR",
  defaultContextLength: 32768,
  trainedMaxContext: 32768,
  kv: { layers: 12, kvHeads: 10, headDim: 128 },
  weightsBytes: 6_672_212_480,
};

/** Every built-in preset, in catalogue order. */
export const LOCAL_AI_PRESETS: readonly ModelPreset[] = [UNLIMITED_OCR_PRESET];

/** The declarations the custom adapter seeds itself with, before machine/profile layers override. */
export function presetDeclarations(): CustomImageDeclaration[] {
  return LOCAL_AI_PRESETS.map((preset) => ({ ...preset }));
}

/** One preset by declaration id, when the registry carries it. */
export function presetById(id: string): ModelPreset | undefined {
  return LOCAL_AI_PRESETS.find((preset) => preset.id === id);
}
