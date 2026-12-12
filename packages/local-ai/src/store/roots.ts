import { randomUUID } from "node:crypto";
import { cp, lstat, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

import { LocalAiError } from "../errors.js";
import type {
  EngineAdapter,
  EngineId,
  LocalAiDeps,
  RelocateRequest,
  StoreRootInfo,
} from "../types.js";

/**
 * Store-root handling shared by every engine: detection, staged (`incomplete/`) downloads,
 * atomic promotion, and explicit relocation.
 *
 * Bytes staged under `<root>/incomplete/` are NEVER listed as runnable models: that directory
 * is a staging area only, and adapters list models from the engine itself, never from here.
 * Relocation is always explicit (stop → move → verify via the engine → roll back on failure);
 * nothing in this module moves a store implicitly.
 */

/** Name of the staging directory under every store root; its contents are never runnable. */
export const STAGED_DIR_NAME = "incomplete";

const ENGINE_IDS: EngineId[] = [
  "docker-model-runner",
  "vllm-docker",
  "ollama",
  "hipfire",
  "custom-image",
];

/** The fixed-code form of an unknown failure: ENOSPC keeps its code, everything else is generic. */
function toLocalAiError(error: unknown): LocalAiError {
  if (error instanceof LocalAiError) return error;
  let code: string | undefined;
  if (error && typeof error === "object" && "code" in error) {
    code = typeof error.code === "string" ? error.code : undefined;
  }
  return new LocalAiError(code === "ENOSPC" ? "LOCAL_AI_DISK_FULL" : "LOCAL_AI_FAILED");
}

/** Abort is surfaced as the generic fixed code past this boundary, never as engine free text. */
function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new LocalAiError("LOCAL_AI_FAILED");
}

/**
 * Report every engine's store root, isolated per engine: one adapter throwing yields a
 * `{ engine, relocatable: false }` entry for it and never rejects the whole call.
 */
export async function detectStoreRoots(
  adapters: Record<EngineId, EngineAdapter>,
  signal?: AbortSignal,
): Promise<StoreRootInfo[]> {
  const roots: StoreRootInfo[] = [];
  for (const engine of ENGINE_IDS) {
    try {
      roots.push(await adapters[engine].storeRoot(signal));
    } catch {
      roots.push({ engine, relocatable: false });
    }
  }
  return roots;
}

/**
 * Create (if needed) and return the staging directory `<root>/incomplete/`.
 * Downloads stage here and are promoted only when complete; staged bytes are never listed
 * as runnable models (adapters list from the engine, not from this directory).
 */
export async function ensureStagedDir(root: string): Promise<string> {
  const stagedDir = join(root, STAGED_DIR_NAME);
  try {
    await mkdir(stagedDir, { recursive: true });
    return stagedDir;
  } catch (error) {
    throw toLocalAiError(error);
  }
}

/** Device id of the nearest existing ancestor of `path`, or undefined when none resolves. */
async function nearestExistingDev(path: string): Promise<number | undefined> {
  let current = resolve(path);
  for (;;) {
    try {
      return (await stat(current)).dev;
    } catch {
      const parent = dirname(current);
      if (parent === current) return undefined;
      current = parent;
    }
  }
}

/**
 * Whether two paths live on the same filesystem, judged by the device of their nearest
 * existing ancestors. Unresolvable ancestry counts as cross-filesystem (false), the
 * conservative answer: promotion then copies instead of assuming a rename will work.
 */
export async function sameFilesystem(a: string, b: string): Promise<boolean> {
  const [aDev, bDev] = await Promise.all([nearestExistingDev(a), nearestExistingDev(b)]);
  return aDev !== undefined && aDev === bDev;
}

/**
 * Total bytes under `root` from a bounded walk (symlinks are not followed, so cycles cannot
 * inflate the count). Returns undefined when the entry cap is exceeded or the tree cannot be
 * read — an unmeasured size must stay unknown rather than being reported as a partial sum.
 */
export async function directoryBytes(
  root: string,
  capEntries = 10_000,
): Promise<number | undefined> {
  let rootStat;
  try {
    rootStat = await lstat(root);
  } catch {
    return undefined;
  }
  if (rootStat.isFile()) return rootStat.size;
  if (!rootStat.isDirectory()) return undefined;

  let total = 0;
  let seen = 0;
  const pending: string[] = [root];
  while (pending.length > 0) {
    const directory = pending.pop();
    if (directory === undefined) break;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return undefined;
    }
    for (const entry of entries) {
      seen += 1;
      if (seen > capEntries) return undefined;
      const entryPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        pending.push(entryPath);
      } else if (entry.isFile()) {
        try {
          total += (await lstat(entryPath)).size;
        } catch {
          return undefined;
        }
      }
      // Symlinks and special files contribute no bytes and are never followed.
    }
  }
  return total;
}

/** Bytes of a file or directory tree for promotion verification; undefined when unmeasurable. */
async function measureBytes(path: string): Promise<number | undefined> {
  const stats = await lstat(path).catch(() => undefined);
  if (stats?.isFile()) return stats.size;
  if (stats?.isDirectory()) return directoryBytes(path, 1_000_000);
  return undefined;
}

/**
 * Move a completed staged path to its destination. Same-filesystem moves are an atomic
 * rename; a cross-device rename (EXDEV) copies to a temporary sibling first, verifies the
 * byte count, renames into place, and only then removes the staged original — so the
 * destination never appears half-written and a failed copy leaves the staged bytes intact.
 */
export async function promoteStaged(stagedPath: string, destPath: string): Promise<void> {
  try {
    await rename(stagedPath, destPath);
    return;
  } catch (error) {
    let code: string | undefined;
    if (error && typeof error === "object" && "code" in error) {
      code = typeof error.code === "string" ? error.code : undefined;
    }
    if (code !== "EXDEV") throw toLocalAiError(error);
  }

  const parent = dirname(destPath);
  const temporaryPath = join(parent, `.promote-${randomUUID()}`);
  try {
    await mkdir(parent, { recursive: true });
    await cp(stagedPath, temporaryPath, { recursive: true });
    const [expected, actual] = await Promise.all([
      measureBytes(stagedPath),
      measureBytes(temporaryPath),
    ]);
    if (expected !== undefined && actual !== undefined && expected !== actual) {
      throw new LocalAiError("LOCAL_AI_FAILED");
    }
    await rename(temporaryPath, destPath);
    await rm(stagedPath, { recursive: true, force: true });
  } catch (error) {
    await rm(temporaryPath, { recursive: true, force: true }).catch(() => undefined);
    throw toLocalAiError(error);
  }
}

/** Options for {@link relocateWithAdapter}: the adapter, the request, deps, optional verifier. */
export interface RelocateWithAdapterOptions {
  adapter: EngineAdapter;
  request: RelocateRequest;
  deps: LocalAiDeps;
  /** Custom post-move verification; defaults to the engine listing / reported root. */
  verify?: (modelId?: string) => Promise<boolean>;
}

interface PlannedMove {
  source: string;
  dest: string;
}

/** The model's own path when the engine locates it under `fromRoot`; otherwise undefined. */
async function locateModelPath(
  adapter: EngineAdapter,
  modelId: string,
  fromRoot: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const root = resolve(fromRoot);
  const candidates: string[] = [];
  const inspected = await adapter.inspect(modelId, signal).catch(() => null);
  if (inspected?.storePath) candidates.push(inspected.storePath);
  if (candidates.length === 0) {
    const listed = await adapter.list(signal).catch(() => []);
    const match = listed.find((model) => model.modelId === modelId);
    if (match?.storePath) candidates.push(match.storePath);
  }
  for (const candidate of candidates) {
    const resolved = resolve(candidate);
    if (resolved !== root && (resolved === root || resolved.startsWith(`${root}/`))) {
      return resolved;
    }
  }
  return undefined;
}

/** Every top-level entry of `fromRoot` except the never-runnable staging directory. */
async function planWholeRootMoves(fromRoot: string, toRoot: string): Promise<PlannedMove[]> {
  const entries = await readdir(fromRoot);
  const moves: PlannedMove[] = [];
  for (const entry of entries) {
    if (entry === STAGED_DIR_NAME) continue;
    moves.push({ source: join(fromRoot, entry), dest: join(toRoot, entry) });
  }
  return moves;
}

/**
 * Relocate bytes generically: refuse non-relocatable stores before anything moves, stop the
 * model (a stop failure aborts before the first move), move only the named model's bytes when
 * the engine locates them under `fromRoot` (else the whole root's contents), then verify
 * through `verify`, or `adapter.list()` containing the model, or — engine-level — the
 * adapter reporting `toRoot` as its root. Any move or verification failure rolls every
 * completed move back to the old copy and throws a fixed code; the model is left stopped.
 */
export async function relocateWithAdapter(options: RelocateWithAdapterOptions): Promise<void> {
  const { adapter, request, verify } = options;
  const { fromRoot, toRoot, modelId, signal } = request;

  const info = await adapter.storeRoot(signal).catch((error: unknown) => {
    throw toLocalAiError(error);
  });
  if (!info.relocatable) throw new LocalAiError("LOCAL_AI_UNSUPPORTED");

  assertNotAborted(signal);
  request.onProgress?.({ state: "running" });
  try {
    await adapter.stop(modelId, { signal });
  } catch (error) {
    throw toLocalAiError(error);
  }

  const completed: PlannedMove[] = [];
  try {
    assertNotAborted(signal);
    let moves: PlannedMove[];
    const located = modelId ? await locateModelPath(adapter, modelId, fromRoot, signal) : undefined;
    if (located) {
      moves = [{ source: located, dest: join(toRoot, relative(resolve(fromRoot), located)) }];
    } else {
      moves = await planWholeRootMoves(fromRoot, toRoot);
    }

    await mkdir(toRoot, { recursive: true });
    for (const move of moves) {
      assertNotAborted(signal);
      await promoteStaged(move.source, move.dest);
      completed.push(move);
    }

    assertNotAborted(signal);
    let verified: boolean;
    try {
      if (verify) {
        verified = await verify(modelId);
      } else if (modelId) {
        const listed = await adapter.list(signal).catch(() => []);
        verified = listed.some((model) => model.modelId === modelId);
      } else {
        const reported = await adapter.storeRoot(signal).catch(() => undefined);
        verified = reported?.root !== undefined && resolve(reported.root) === resolve(toRoot);
      }
    } catch {
      verified = false;
    }
    if (!verified) throw new LocalAiError("LOCAL_AI_FAILED");
  } catch (error) {
    // Roll back best-effort, newest first: the old copy must be whole again before we report.
    for (const move of [...completed].reverse()) {
      await promoteStaged(move.dest, move.source).catch(() => undefined);
    }
    throw toLocalAiError(error);
  }
  request.onProgress?.({ state: "succeeded" });
}

/**
 * Relocate `request.engine`'s store: the adapter's native `relocateStore` hook runs first when
 * the adapter implements one and its store is relocatable; otherwise the generic
 * stop → move → verify → roll-back flow moves the bytes. A store the engine fully manages
 * (`relocatable: false`) is refused with `LOCAL_AI_UNSUPPORTED` before anything moves.
 */
export async function relocateStore(
  adapters: Record<EngineId, EngineAdapter>,
  deps: LocalAiDeps,
  request: RelocateRequest,
): Promise<void> {
  const adapter = adapters[request.engine];
  if (!adapter) throw new LocalAiError("LOCAL_AI_UNSUPPORTED");

  const info = await adapter.storeRoot(request.signal).catch((error: unknown) => {
    throw toLocalAiError(error);
  });
  if (!info.relocatable) throw new LocalAiError("LOCAL_AI_UNSUPPORTED");

  if (adapter.relocateStore) {
    await adapter.relocateStore(request).catch((error: unknown) => {
      throw toLocalAiError(error);
    });
    return;
  }
  await relocateWithAdapter({ adapter, request, deps });
}
