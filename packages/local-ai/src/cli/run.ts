import { createEngineAdapters } from "../registry.js";
import type { EngineId } from "../types.js";

const HELP = `local-ai — host-local engine debugging (no server required)

Usage:
  bun run cli detect [--engine <id>]   Report each engine's availability as JSON.
  bun run cli models [--engine <id>]   List managed models as JSON.

Engines: docker-model-runner, vllm-docker, ollama, hipfire, custom-image.
Detection installs nothing; a missing engine is reported, never fetched.`;

/** Whether `value` names a supported engine. */
function isEngineId(value: string): value is EngineId {
  return [
    "docker-model-runner",
    "vllm-docker",
    "ollama",
    "hipfire",
    "custom-image",
  ].includes(value);
}

/** Host-local debugging entrypoint: detection and model listing only, no management actions. */
export async function runCli(args: string[]): Promise<void> {
  const [command, ...rest] = args;
  if (command === undefined || command === "help" || command === "--help") {
    console.log(HELP);
    return;
  }
  let engine: EngineId | undefined;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--engine") {
      const value = rest[i + 1];
      if (value === undefined || !isEngineId(value)) {
        throw new Error(`Unknown engine: ${value ?? "(missing)"}`);
      }
      engine = value;
    }
  }

  const adapters = createEngineAdapters({});
  const selected = engine ? [adapters[engine]] : Object.values(adapters);
  try {
    if (command === "detect") {
      const detections = await Promise.all(selected.map((adapter) => adapter.detect()));
      console.log(JSON.stringify(detections, null, 2));
      return;
    }
    if (command === "models") {
      const models = await Promise.all(selected.map((adapter) => adapter.list()));
      console.log(JSON.stringify(models.flat(), null, 2));
      return;
    }
    throw new Error(`Unknown command: ${command}\n\n${HELP}`);
  } finally {
    await Promise.all(selected.map((adapter) => adapter.close()));
  }
}
