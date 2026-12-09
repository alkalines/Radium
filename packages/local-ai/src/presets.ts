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

/** One built-in serving recipe. `argv` tokens may contain `{model}` and `{context}` substitutions. */
export interface ModelPreset extends CustomImageDeclaration {
  /** What this recipe is, for CLI/catalogue text; never rendered as a model fact. */
  description: string;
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
  label: "baidu/Unlimited-OCR",
  description:
    "Baidu Unlimited-OCR document parsing (OCR) on the dedicated vLLM image; needs a GPU, ~8 GiB VRAM at BF16.",
  image: "vllm/vllm-openai:unlimited-ocr",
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
