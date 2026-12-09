import { resolveDeps } from "./defaults.js";
import { createCustomImageAdapter } from "./engines/custom.js";
import { createDmrAdapter } from "./engines/dmr.js";
import { createHipfireAdapter } from "./engines/hipfire.js";
import { createOllamaAdapter } from "./engines/ollama.js";
import { createVllmAdapter } from "./engines/vllm.js";
import { presetDeclarations } from "./presets.js";
import type { EngineAdapter, EngineId, LocalAiDeps } from "./types.js";

/**
 * Every supported engine adapter, keyed by engine id. Detection is per-adapter and isolated:
 * one unavailable engine never affects the reported state of the others, and nothing here
 * installs an engine, Docker, or a runtime the owner has not already chosen.
 */
export function createEngineAdapters(deps: LocalAiDeps): Record<EngineId, EngineAdapter> {
  const resolved = resolveDeps(deps);
  // Built-in presets seed the custom adapter; host-supplied declarations override them by id.
  resolved.customImages = [...presetDeclarations(), ...(resolved.customImages ?? [])];
  return {
    "docker-model-runner": createDmrAdapter(resolved),
    "vllm-docker": createVllmAdapter(resolved),
    ollama: createOllamaAdapter(resolved),
    hipfire: createHipfireAdapter(resolved),
    "custom-image": createCustomImageAdapter(resolved),
  };
}
