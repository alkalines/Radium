import { mkdir, rm, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";

import { resolveDeps } from "../defaults.js";
import { LocalAiError } from "../errors.js";
import { localAiStateDirectory } from "./docker.js";
import type {
  EngineAdapter,
  EngineDetection,
  EngineProfile,
  LocalAiDeps,
  ModelInfo,
  OwnedChild,
  StoreRootInfo,
} from "../types.js";
import {
  appendBoundedLines,
  arrayOf,
  bareDigest,
  boundedTail,
  directoryBytesUsed,
  fetchJson,
  fetchOk,
  isLoopbackUrl,
  normalizeBaseUrl,
  numberOf,
  parseVersionOutput,
  pollUntil,
  recordOf,
  stringOf,
  type FetchFunction,
  type JsonResponse,
} from "./http.js";

/*
 * Ollama adapter (task 1.4a): HTTP API on 127.0.0.1:11434 by default (`OLLAMA_HOST` may carry
 * a bare host[:port], normalized to that default port when bare). Like DMR it is unauthenticated
 * and loopback-only unless a profile opts in. Detection choice (documented per task): the
 * engine reports available when the service answers OR when the `ollama` binary is present
 * (version then comes from `ollama --version`); neither means "not-installed". Detection never
 * spawns anything — `start()` is the only path that launches an owned `ollama serve` child, and
 * then only when the binary exists and nothing is listening. Adapters are stateless per call,
 * so a failed pull or remove never disturbs models already running.
 */

const ENGINE_ID = "ollama" as const;
const DEFAULT_BASE_URL = "http://127.0.0.1:11434";
const DEFAULT_PORT = 11434;
const START_TIMEOUT_MS = 10_000;

/** explicit endpoint wins; otherwise a bare `OLLAMA_HOST` host[:port] gains scheme + default port. */
function resolveBaseUrl(
  explicit: string | undefined,
  env: Record<string, string | undefined>,
): string {
  if (explicit !== undefined) return normalizeBaseUrl(explicit);
  const host = env.OLLAMA_HOST?.trim() ?? "";
  if (host === "") return DEFAULT_BASE_URL;
  if (host.startsWith("http://") || host.startsWith("https://")) return normalizeBaseUrl(host);
  const authority = host.split("/")[0] ?? host;
  return authority.includes(":") ? `http://${authority}` : `http://${authority}:${DEFAULT_PORT}`;
}

/** Map one Ollama tags/show entry to the harmonized model shape; `loadedNames` comes from `/api/ps`. */
function mapOllamaEntry(entry: unknown, loadedNames: ReadonlySet<string>): ModelInfo | null {
  const record = recordOf(entry);
  if (record === null) return null;
  const modelId = stringOf(record.name) ?? stringOf(record.model) ?? stringOf(record.id);
  if (modelId === undefined) return null;
  const details = recordOf(record.details);
  const family = stringOf(details?.family);
  const fingerprint = `${modelId} ${family ?? ""}`.toLowerCase();
  const loaded = loadedNames.has(modelId) || loadedNames.has(modelId.split(":")[0] ?? modelId);

  const info: ModelInfo = {
    engine: ENGINE_ID,
    modelId,
    capabilities: fingerprint.includes("embed") ? ["embeddings"] : ["chat"],
    capabilitiesKnown: true,
    state: loaded ? "loaded" : "unloaded",
  };
  const digest = bareDigest(stringOf(record.digest));
  if (digest !== undefined) info.digest = digest;
  const sizeBytes = numberOf(record.size);
  if (sizeBytes !== undefined) info.sizeBytes = sizeBytes;
  const format = stringOf(details?.format);
  if (format !== undefined) info.format = format;
  if (family !== undefined) info.architecture = family;
  const quantVariant = stringOf(details?.quantization_level);
  if (quantVariant !== undefined) info.quantVariant = quantVariant;
  return info;
}

/**
 * Engine-native pull name: callers usually pass the full tag (`name:quant`) as the reference;
 * a separate variant is appended as the tag only when the reference carries no `:` yet, so an
 * explicit variant is honored without ever rewriting one already encoded in the reference.
 */
function resolvePullName(reference: string, variant: string | undefined): string {
  if (variant !== undefined && !reference.includes(":")) return `${reference}:${variant}`;
  return reference;
}

/** Create the Ollama adapter; all host access goes through the injected deps. */
export function createOllamaAdapter(deps: LocalAiDeps): EngineAdapter {
  const resolved = resolveDeps(deps);
  const fetchFn: FetchFunction = resolved.fetch;
  const base = resolveBaseUrl(resolved.endpoints?.[ENGINE_ID], resolved.env ?? {});
  const loopback = isLoopbackUrl(base);
  const logLines: string[] = [];
  let ownedChild: OwnedChild | undefined;

  function assertLoopback(profile?: EngineProfile): void {
    if (loopback) return;
    if (profile?.engine === ENGINE_ID && profile.nonLoopbackOptIn === true) return;
    throw new LocalAiError("LOCAL_AI_ENGINE_UNAVAILABLE");
  }

  function send(path: string, init?: RequestInit): Promise<JsonResponse> {
    return fetchJson(fetchFn, `${base}${path}`, init);
  }

  async function postOrThrow(path: string, body: unknown, signal?: AbortSignal): Promise<unknown> {
    const response = await send(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    if (response.ok) return response.value;
    throw new LocalAiError(
      response.status === 0 ? "LOCAL_AI_ENGINE_UNAVAILABLE" : "LOCAL_AI_FAILED",
    );
  }

  /**
   * The binary this adapter runs: an explicit dep, else the user-space install under the state
   * directory, else PATH. PATH-with-separator resolution in `which` doubles as an existence
   * check for the state-directory candidate.
   */
  function binaryPath(): string | null {
    if (resolved.ollamaBinary) {
      const explicit = resolved.which(resolved.ollamaBinary);
      if (explicit !== null) return explicit;
    }
    const stateBinary = join(localAiStateDirectory(resolved), "ollama", "bin", "ollama");
    const installed = resolved.which(stateBinary);
    if (installed !== null) return installed;
    return resolved.which("ollama");
  }

  function availableDetection(version: string | undefined): EngineDetection {
    const detection: EngineDetection = {
      engine: ENGINE_ID,
      available: true,
      unloadSupport: "native",
      endpoint: { url: `${base}/v1`, kind: "openai-compatible" },
    };
    if (version !== undefined) detection.version = version;
    return detection;
  }

  async function health(signal?: AbortSignal): Promise<boolean> {
    if (!loopback) return false;
    return fetchOk(fetchFn, `${base}/api/tags`, signal);
  }

  async function detect(signal?: AbortSignal): Promise<EngineDetection> {
    if (!loopback) {
      return {
        engine: ENGINE_ID,
        available: false,
        reason: "non-loopback-refused",
        unloadSupport: "native",
      };
    }
    const tags = await send("/api/tags", { signal });
    if (tags.ok) {
      const versionResponse = await send("/api/version", { signal });
      const version = versionResponse.ok
        ? stringOf(recordOf(versionResponse.value)?.version)
        : undefined;
      return availableDetection(version);
    }
    const binary = binaryPath();
    if (binary !== null) {
      let version: string | undefined;
      try {
        const result = await resolved.process.run(binary, ["--version"], { signal });
        appendBoundedLines(logLines, result.stdout);
        appendBoundedLines(logLines, result.stderr);
        if (result.exitCode === 0) version = parseVersionOutput(result.stdout);
      } catch {
        version = undefined;
      }
      return availableDetection(version);
    }
    return {
      engine: ENGINE_ID,
      available: false,
      reason: "not-installed",
      unloadSupport: "native",
    };
  }

  async function runningNames(signal?: AbortSignal): Promise<Set<string>> {
    const names = new Set<string>();
    const response = await send("/api/ps", { signal });
    if (!response.ok) return names;
    for (const entry of arrayOf(recordOf(response.value)?.models)) {
      const record = recordOf(entry);
      const name = record === null ? undefined : (stringOf(record.name) ?? stringOf(record.model));
      if (name !== undefined) {
        names.add(name);
        names.add(name.split(":")[0] ?? name);
      }
    }
    return names;
  }

  async function list(signal?: AbortSignal): Promise<ModelInfo[]> {
    assertLoopback();
    const response = await send("/api/tags", { signal });
    if (!response.ok) {
      throw new LocalAiError(
        response.status === 0 ? "LOCAL_AI_ENGINE_UNAVAILABLE" : "LOCAL_AI_FAILED",
      );
    }
    const loadedNames = await runningNames(signal);
    const models: ModelInfo[] = [];
    for (const entry of arrayOf(recordOf(response.value)?.models)) {
      const model = mapOllamaEntry(entry, loadedNames);
      if (model !== null) models.push(model);
    }
    return models;
  }

  async function inspect(modelId: string, signal?: AbortSignal): Promise<ModelInfo | null> {
    assertLoopback();
    const shown = await send("/api/show", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: modelId }),
      signal,
    });
    const listed = (await list(signal).catch(() => [])).find((entry) => entry.modelId === modelId);
    if (!shown.ok) return listed ?? null;
    const shownRecord = recordOf(shown.value);
    const details = recordOf(shownRecord?.details);
    if (listed !== undefined) {
      const merged: ModelInfo = { ...listed };
      const format = stringOf(details?.format);
      if (format !== undefined) merged.format = format;
      const family = stringOf(details?.family);
      if (family !== undefined) merged.architecture = family;
      const quantVariant = stringOf(details?.quantization_level);
      if (quantVariant !== undefined) merged.quantVariant = quantVariant;
      // GGUF show payloads carry the trained context as `<arch>.context_length` in model_info.
      const modelInfo = recordOf(shownRecord?.model_info);
      if (modelInfo !== null) {
        let trainedMax: number | undefined;
        for (const [key, value] of Object.entries(modelInfo)) {
          if (key.endsWith(".context_length") && typeof value === "number" && value > 0) {
            trainedMax = trainedMax === undefined ? value : Math.max(trainedMax, value);
          }
        }
        if (trainedMax !== undefined) merged.trainedMaxContext = Math.trunc(trainedMax);
      }
      return merged;
    }
    return mapOllamaEntry(
      {
        name: modelId,
        digest: stringOf(shownRecord?.digest),
        size: numberOf(shownRecord?.size),
        details: shownRecord?.details,
      },
      new Set<string>(),
    );
  }

  function fallbackModel(modelId: string, state: ModelInfo["state"]): ModelInfo {
    return {
      engine: ENGINE_ID,
      modelId,
      capabilities: ["chat"],
      capabilitiesKnown: false,
      state,
    };
  }

  async function generateWithKeepAlive(
    modelId: string,
    keepAlive: string | number,
    options?: { signal?: AbortSignal; contextLength?: number },
  ): Promise<ModelInfo> {
    await postOrThrow(
      "/api/generate",
      {
        model: modelId,
        prompt: "",
        stream: false,
        keep_alive: keepAlive,
        // The profile's context is effective at load: Ollama sizes the loaded model from
        // `options.num_ctx` on the request that loads it.
        ...(options?.contextLength !== undefined
          ? { options: { num_ctx: options.contextLength } }
          : {}),
      },
      options?.signal,
    );
    const loaded = keepAlive !== 0;
    const info =
      (await inspect(modelId, options?.signal).catch(() => null)) ??
      fallbackModel(modelId, loaded ? "loaded" : "unloaded");
    info.state = loaded ? "loaded" : "unloaded";
    return info;
  }

  function profileKeepAlive(options?: { profile?: EngineProfile }): string {
    const profile = options?.profile;
    return profile?.engine === ENGINE_ID ? (profile.keepAlive ?? "5m") : "5m";
  }

  function profileContext(options?: { profile?: EngineProfile }): number | undefined {
    const profile = options?.profile;
    return profile?.engine === ENGINE_ID ? profile.contextLength : undefined;
  }

  async function ensureServing(): Promise<void> {
    if (await health()) return;
    const binary = binaryPath();
    if (binary === null) throw new LocalAiError("LOCAL_AI_ENGINE_UNAVAILABLE");
    if (ownedChild === undefined) {
      const child = resolved.spawnOwned(binary, ["serve"]);
      ownedChild = child;
      child.onExit(() => {
        if (ownedChild === child) ownedChild = undefined;
      });
    }
    const ready = await pollUntil(() => health(), resolved.now, START_TIMEOUT_MS);
    if (!ready) throw new LocalAiError("LOCAL_AI_ENGINE_UNAVAILABLE");
  }

  return {
    id: ENGINE_ID,

    detect,

    capabilityMatrix() {
      return { engine: ENGINE_ID, formats: ["gguf"], unloadSupport: "native" as const };
    },

    list,

    inspect,

    async install(request) {
      // User-space install needs no privilege: fetch the official Linux tarball into the state
      // directory and unpack it there. Other platforms/architectures are owner instructions
      // (`LOCAL_AI_UNSUPPORTED`), never a guessed download.
      if (binaryPath() !== null) {
        request.onProgress?.({ state: "succeeded" });
        return { status: "installed" as const };
      }
      const archByNodeArch: Record<string, string> = { x64: "amd64", arm64: "arm64" };
      const arch = process.platform === "linux" ? archByNodeArch[process.arch] : undefined;
      if (arch === undefined) throw new LocalAiError("LOCAL_AI_UNSUPPORTED");
      const tarBinary = resolved.which("tar");
      if (tarBinary === null) throw new LocalAiError("LOCAL_AI_UNSUPPORTED");
      request.onProgress?.({ state: "running" });
      const dir = join(localAiStateDirectory(resolved), "ollama");
      const archive = join(dir, `ollama-linux-${arch}.tgz`);
      try {
        await mkdir(dir, { recursive: true });
        let response: Response;
        try {
          response = await fetchFn(`https://ollama.com/download/ollama-linux-${arch}.tgz`, {
            signal: request.signal,
          });
        } catch {
          throw new LocalAiError("LOCAL_AI_DOWNLOAD_FAILED");
        }
        if (!response.ok) throw new LocalAiError("LOCAL_AI_DOWNLOAD_FAILED");
        await writeFile(archive, new Uint8Array(await response.arrayBuffer()));
        const result = await resolved.process.run(tarBinary, ["-xzf", archive, "-C", dir], {
          signal: request.signal,
        });
        if (result.exitCode !== 0) throw new LocalAiError("LOCAL_AI_FAILED");
        if (binaryPath() === null) throw new LocalAiError("LOCAL_AI_FAILED");
      } catch (error) {
        request.onProgress?.({ state: "failed" });
        throw error instanceof LocalAiError ? error : new LocalAiError("LOCAL_AI_FAILED");
      } finally {
        await unlink(archive).catch(() => undefined);
      }
      request.onProgress?.({ state: "succeeded" });
      return { status: "installed" as const };
    },

    async uninstall(request) {
      // Removes only the user-space install under the state directory. A system/PATH Ollama
      // is the owner's own install, never Radium's to remove: unsupported, honestly.
      const dir = join(localAiStateDirectory(resolved), "ollama");
      const stateBinary = join(dir, "bin", "ollama");
      if (resolved.which(stateBinary) === null) {
        throw new LocalAiError("LOCAL_AI_UNSUPPORTED");
      }
      request.onProgress?.({ state: "running" });
      try {
        await rm(dir, { recursive: true, force: true });
      } catch (error) {
        request.onProgress?.({ state: "failed" });
        throw error instanceof LocalAiError ? error : new LocalAiError("LOCAL_AI_FAILED");
      }
      request.onProgress?.({ state: "succeeded" });
      return { status: "uninstalled" as const };
    },

    async pull(request) {
      assertLoopback();
      const name = resolvePullName(request.reference, request.variant);
      request.onProgress?.({ state: "running" });
      const handleLine = (line: string): void => {
        if (line.trim() === "") return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line) as unknown;
        } catch {
          return;
        }
        const record = recordOf(parsed);
        if (record === null) return;
        if (record.error !== undefined) throw new LocalAiError("LOCAL_AI_DOWNLOAD_FAILED");
        const total = numberOf(record.total);
        const completed = numberOf(record.completed);
        if (total !== undefined && completed !== undefined && total > 0) {
          const progressPercent = Math.min(100, Math.max(0, (completed / total) * 100));
          request.onProgress?.({ state: "running", progressPercent });
        } else if (stringOf(record.status) !== undefined) {
          request.onProgress?.({ state: "running" });
        }
      };
      try {
        let response: Response;
        try {
          response = await fetchFn(`${base}/api/pull`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name, stream: true }),
            signal: request.signal,
          });
        } catch {
          throw new LocalAiError("LOCAL_AI_DOWNLOAD_FAILED");
        }
        if (!response.ok) throw new LocalAiError("LOCAL_AI_DOWNLOAD_FAILED");
        if (response.body !== null) {
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            buffer += decoder.decode(chunk.value, { stream: true });
            let newline = buffer.indexOf("\n");
            while (newline >= 0) {
              handleLine(buffer.slice(0, newline));
              buffer = buffer.slice(newline + 1);
              newline = buffer.indexOf("\n");
            }
          }
          buffer += decoder.decode();
          handleLine(buffer);
        } else {
          for (const line of (await response.text()).split(/\r?\n/)) handleLine(line);
        }
      } catch (error) {
        request.onProgress?.({ state: "failed" });
        throw error instanceof LocalAiError ? error : new LocalAiError("LOCAL_AI_DOWNLOAD_FAILED");
      }
      const model =
        (await inspect(name, request.signal).catch(() => null)) ?? fallbackModel(name, "unloaded");
      request.onProgress?.({ state: "succeeded" });
      return model;
    },

    async remove(modelId, options) {
      assertLoopback(options?.profile);
      await postOrThrow("/api/delete", { name: modelId }, options?.signal);
    },

    load(modelId, options) {
      assertLoopback(options?.profile);
      return generateWithKeepAlive(modelId, profileKeepAlive(options), {
        ...options,
        contextLength: profileContext(options),
      });
    },

    unload(modelId, options) {
      assertLoopback(options?.profile);
      return generateWithKeepAlive(modelId, 0, options);
    },

    async start(modelId, options) {
      assertLoopback(options?.profile);
      if (modelId !== undefined) {
        return generateWithKeepAlive(modelId, profileKeepAlive(options), {
          ...options,
          contextLength: profileContext(options),
        });
      }
      await ensureServing();
      return null;
    },

    async stop(modelId, options) {
      assertLoopback(options?.profile);
      if (modelId !== undefined) return generateWithKeepAlive(modelId, 0, options);
      if (ownedChild === undefined) throw new LocalAiError("LOCAL_AI_UNSUPPORTED");
      const child = ownedChild;
      ownedChild = undefined;
      await child.stop();
      return null;
    },

    health,

    async tailLog(lines) {
      return boundedTail(logLines, lines ?? 200);
    },

    async storeRoot() {
      const fromEnv = resolved.env?.OLLAMA_MODELS;
      const root =
        fromEnv !== undefined && fromEnv.length > 0
          ? fromEnv
          : join(resolved.homeDir ?? resolved.env?.HOME ?? homedir(), ".ollama", "models");
      const info: StoreRootInfo = {
        engine: ENGINE_ID,
        root,
        relocatable: true,
      };
      const bytesUsed = await directoryBytesUsed(root);
      if (bytesUsed !== undefined) info.bytesUsed = bytesUsed;
      return info;
    },

    async importLocal(request) {
      assertLoopback();
      if (request.sourceFile === undefined) throw new LocalAiError("LOCAL_AI_UNSUPPORTED");
      const name = request.modelId ?? basename(request.sourceFile);
      await postOrThrow("/api/create", { name, from: request.sourceFile }, request.signal);
      return (
        (await inspect(name, request.signal).catch(() => null)) ?? fallbackModel(name, "unloaded")
      );
    },

    async close() {
      if (ownedChild === undefined) return;
      const child = ownedChild;
      ownedChild = undefined;
      await child.stop();
    },
  };
}
