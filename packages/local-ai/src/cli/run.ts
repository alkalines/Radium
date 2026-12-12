import { LocalAiError } from "../errors.js";
import { LocalAiManager, type LocalAiSnapshot, type ManagerPreflightInput } from "../manager.js";
import { presetDeclarations, LOCAL_AI_PRESETS } from "../presets.js";
import { selectVariant } from "../reference/resolve.js";
import type { PreflightVerdict } from "../preflight.js";
import type {
  EngineDetection,
  EngineId,
  EngineProfile,
  InstallResult,
  ModelInfo,
  OperationProgress,
  PullRequest,
  ResolvedReference,
  UninstallResult,
} from "../types.js";

const HELP = `local-ai — host-local engine management (no server required)

Usage:
  bun run cli status                                 Print the full current snapshot as JSON.
  bun run cli detect [--engine <id>]                 Report each engine's availability as JSON.
  bun run cli models [--engine <id>]                 List managed models as JSON.
  bun run cli presets                                List built-in serving presets as JSON.
  bun run cli install --engine <id> [--image <ref>] [--model <id>]
                                                     Make an engine ready (binary / runtime image).
  bun run cli uninstall --engine <id> [--model <id>] [--image <ref>]
                                                     Delete an install (image / user-space binary;
                                                     a preset's container and cached weights too).
  bun run cli resolve <reference>                    Resolve a model reference without downloading.
  bun run cli preflight <reference> [--variant <id>] [--context <n>]
                                                     Estimate footprint/fit for a reference.
  bun run cli pull --engine <id> <reference> [--variant <id>] [--context <n>] [--image <ref>]
  bun run cli start --engine <id> [--model <id>] [--context <n>] [--image <ref>]
  bun run cli stop --engine <id> [--model <id>]
  bun run cli remove --engine <id> <model>

Engines: docker-model-runner, vllm-docker, ollama, hipfire, custom-image.
This CLI runs with your own host privileges and never signs server commands: detection and
listing install nothing, install performs only unprivileged steps (privileged remainders fail
with LOCAL_AI_SUDO_REQUIRED — run the engine's install instructions yourself), and anything it
starts shows up identically in the Worker report afterwards.`;

/** The manager surface the CLI drives; the real `LocalAiManager` satisfies it structurally. */
export interface CliManager {
  snapshot(opts?: { signal?: AbortSignal }): Promise<LocalAiSnapshot>;
  detectAll(signal?: AbortSignal): Promise<EngineDetection[]>;
  listModels(engine?: EngineId, signal?: AbortSignal): Promise<ModelInfo[]>;
  install(
    engine: EngineId,
    req: {
      image?: string;
      modelId?: string;
      runMode?: "binary" | "docker";
      signal?: AbortSignal;
    },
  ): Promise<InstallResult>;
  uninstall(
    engine: EngineId,
    req: {
      image?: string;
      modelId?: string;
      runMode?: "binary" | "docker";
      signal?: AbortSignal;
    },
  ): Promise<UninstallResult>;
  resolveReference(reference: string, clientId?: string): Promise<ResolvedReference>;
  preflight(input: ManagerPreflightInput): Promise<PreflightVerdict>;
  pull(req: PullRequest & { engine: EngineId }): Promise<ModelInfo>;
  start(
    engine: EngineId,
    modelId?: string,
    opts?: { profile?: EngineProfile; onProgress?: (progress: OperationProgress) => void },
  ): Promise<ModelInfo | null>;
  stop(engine: EngineId, modelId?: string): Promise<ModelInfo | null>;
  remove(engine: EngineId, modelId: string): Promise<void>;
  close(): Promise<void>;
}

/** Whether `value` names a supported engine. */
function isEngineId(value: string): value is EngineId {
  return ["docker-model-runner", "vllm-docker", "ollama", "hipfire", "custom-image"].includes(
    value,
  );
}

interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string>;
}

/** Split argv into positionals and `--flag value` pairs; unknown shape is the caller's help text. */
function parseArgs(args: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const token = args[i] ?? "";
    if (token.startsWith("--")) {
      const value = args[i + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`Missing value for ${token}\n\n${HELP}`);
      }
      flags.set(token, value);
      i += 1;
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

function requireEngine(flags: Map<string, string>): EngineId {
  const value = flags.get("--engine");
  if (value === undefined || !isEngineId(value)) {
    throw new Error(`--engine must name a supported engine\n\n${HELP}`);
  }
  return value;
}

/** `--mode docker|binary` for the binary-capable engines (Ollama, Hipfire); unset is binary. */
function parseRunMode(flags: Map<string, string>): "binary" | "docker" | undefined {
  const raw = flags.get("--mode");
  if (raw === undefined) return undefined;
  if (raw !== "binary" && raw !== "docker") {
    throw new Error(`Invalid --mode: ${raw} (expected binary or docker)`);
  }
  return raw;
}

function parseContext(flags: Map<string, string>): number | undefined {
  const raw = flags.get("--context");
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 10_000_000) {
    throw new Error(`Invalid --context: ${raw}`);
  }
  return value;
}

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

/** Host-local entrypoint: manager operations as bounded JSON, no server and no signing. */
export async function runCli(args: string[], manager?: CliManager): Promise<void> {
  const [command, ...rest] = args;
  if (command === undefined || command === "help" || command === "--help") {
    console.log(HELP);
    return;
  }
  const ownManager = manager === undefined;
  const cliManager: CliManager = manager ?? new LocalAiManager({ env: process.env });
  try {
    const { positionals, flags } = parseArgs(rest);
    switch (command) {
      case "status": {
        // One fresh scan: detections, models, hardware, and tracked operations as one document —
        // the same snapshot a Worker report is built from, refreshed at call time.
        printJson(await cliManager.snapshot());
        return;
      }
      case "detect": {
        const engineFlag = flags.get("--engine");
        const detections = await cliManager.detectAll();
        printJson(
          engineFlag === undefined
            ? detections
            : detections.filter((entry) => entry.engine === engineFlag),
        );
        return;
      }
      case "models": {
        const engineFlag = flags.get("--engine");
        if (engineFlag !== undefined && !isEngineId(engineFlag)) {
          throw new Error(`Unknown engine: ${engineFlag}\n\n${HELP}`);
        }
        printJson(await cliManager.listModels(engineFlag));
        return;
      }
      case "presets": {
        printJson(
          LOCAL_AI_PRESETS.map((preset) => ({
            ...presetDeclarations().find((entry) => entry.id === preset.id),
            description: preset.description,
          })),
        );
        return;
      }
      case "install": {
        const engine = requireEngine(flags);
        const image = flags.get("--image");
        const modelId = flags.get("--model");
        const runMode = parseRunMode(flags);
        printJson(
          await cliManager.install(engine, {
            ...(image !== undefined ? { image } : {}),
            ...(modelId !== undefined ? { modelId } : {}),
            ...(runMode !== undefined ? { runMode } : {}),
          }),
        );
        return;
      }
      case "uninstall": {
        const engine = requireEngine(flags);
        const image = flags.get("--image");
        const modelId = flags.get("--model");
        const runMode = parseRunMode(flags);
        printJson(
          await cliManager.uninstall(engine, {
            ...(image !== undefined ? { image } : {}),
            ...(modelId !== undefined ? { modelId } : {}),
            ...(runMode !== undefined ? { runMode } : {}),
          }),
        );
        return;
      }
      case "resolve": {
        const reference = positionals[0];
        if (reference === undefined) throw new Error(`Missing model reference\n\n${HELP}`);
        printJson(await cliManager.resolveReference(reference));
        return;
      }
      case "preflight": {
        const reference = positionals[0];
        if (reference === undefined) throw new Error(`Missing model reference\n\n${HELP}`);
        const resolution = await cliManager.resolveReference(reference);
        const variantFlag = flags.get("--variant");
        const variant =
          variantFlag !== undefined ? selectVariant(resolution, variantFlag) : undefined;
        if (variantFlag !== undefined && variant === null) {
          throw new LocalAiError("LOCAL_AI_VARIANT_MISSING");
        }
        const contextLength = parseContext(flags);
        printJson(
          await cliManager.preflight({
            resolution,
            ...(variant !== undefined ? { variant } : {}),
            ...(contextLength !== undefined ? { contextLength } : {}),
          }),
        );
        return;
      }
      case "pull": {
        const engine = requireEngine(flags);
        const reference = positionals[0];
        if (reference === undefined) throw new Error(`Missing model reference\n\n${HELP}`);
        const variant = flags.get("--variant");
        const image = flags.get("--image");
        const contextLength = parseContext(flags);
        const runMode = parseRunMode(flags);
        // Hipfire's pull executes per its run mode (inside the container in Docker mode),
        // so the mode rides the pull request as its profile.
        const profile: EngineProfile | undefined =
          engine === "hipfire" && (runMode !== undefined || image !== undefined)
            ? {
                engine,
                ...(runMode !== undefined ? { runMode } : {}),
                ...(image !== undefined ? { image } : {}),
              }
            : undefined;
        printJson(
          await cliManager.pull({
            engine,
            reference,
            ...(variant !== undefined ? { variant } : {}),
            ...(image !== undefined ? { image } : {}),
            ...(contextLength !== undefined ? { contextLength } : {}),
            ...(profile !== undefined ? { profile } : {}),
          }),
        );
        return;
      }
      case "start": {
        const engine = requireEngine(flags);
        const modelId = flags.get("--model") ?? positionals[0];
        const image = flags.get("--image");
        const contextLength = parseContext(flags);
        const runMode = parseRunMode(flags);
        let profile: EngineProfile | undefined;
        if (engine === "vllm-docker" && (image !== undefined || contextLength !== undefined)) {
          profile = {
            engine,
            ...(image !== undefined ? { image } : {}),
            ...(contextLength !== undefined ? { contextLength } : {}),
          };
        } else if (engine === "ollama") {
          if (contextLength !== undefined || runMode !== undefined || image !== undefined) {
            profile = {
              engine,
              ...(contextLength !== undefined ? { contextLength } : {}),
              ...(runMode !== undefined ? { runMode } : {}),
              ...(image !== undefined ? { image } : {}),
            };
          }
        } else if (engine === "hipfire" && (runMode !== undefined || image !== undefined)) {
          profile = {
            engine,
            ...(runMode !== undefined ? { runMode } : {}),
            ...(image !== undefined ? { image } : {}),
          };
        }
        printJson(
          await cliManager.start(engine, modelId, profile === undefined ? {} : { profile }),
        );
        return;
      }
      case "stop": {
        const engine = requireEngine(flags);
        const modelId = flags.get("--model") ?? positionals[0];
        printJson(await cliManager.stop(engine, modelId));
        return;
      }
      case "remove": {
        const engine = requireEngine(flags);
        const modelId = positionals[0];
        if (modelId === undefined) throw new Error(`Missing model id\n\n${HELP}`);
        await cliManager.remove(engine, modelId);
        printJson({ removed: modelId, engine });
        return;
      }
      default:
        throw new Error(`Unknown command: ${command}\n\n${HELP}`);
    }
  } finally {
    if (ownManager) await cliManager.close().catch(() => undefined);
  }
}
