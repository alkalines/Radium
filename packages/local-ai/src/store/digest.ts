import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, lstat, stat } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";

import { LocalAiError } from "../errors.js";
import type { EngineAdapter, EngineId, ModelInfo, StoreRootInfo } from "../types.js";
import { sameFilesystem, STAGED_DIR_NAME } from "./roots.js";

/**
 * Content-digest index over the engine stores this machine can read, plus import planning.
 *
 * Engines keep bytes in incompatible arrangements, so sharing is built on content identity:
 * single files keyed by sha256 (engine-exposed digests first — an Ollama blob's *filename* is
 * its sha256, used as the digest without re-hashing the bytes), repository directories keyed
 * by a fileset digest over their sorted weight/config files. Name or tag matches never imply
 * identity. The index is built in two passes deduped by `(engine, path)`: adapter-listed
 * models first (their digests are authoritative), then a loose-file scan that hashes only
 * files no engine described.
 */

/** One indexed piece of weight bytes and the Radium references that keep it alive. */
export interface DigestEntry {
  digest: string;
  engine: EngineId;
  path: string;
  sizeBytes: number;
  modelId?: string;
  /** Reference ids (`"engine:modelId"`) this package created or observed for these bytes. */
  refs: string[];
}

/** The index: entries by digest, plus each repository directory's fileset digest by path. */
export interface DigestIndex {
  byDigest: Map<string, DigestEntry[]>;
  /** Directory path → its fileset digest, for directories containing `*.safetensors`. */
  filesetDigests?: Map<string, string>;
}

/** File extensions that make up a repository model's weight/config fileset. */
export const FILESET_EXTENSIONS = [".safetensors", ".gguf", ".json", ".bin", ".pt", ".pth"];

/**
 * The fileset digest of one repository directory: sha256 over sorted `basename:sha256:size`
 * lines. Shared by the store scanner (hashing real files) and reference resolution (hashing the
 * hub's stated oids/sizes for the same set), so both sides name identical bytes identically.
 */
export function filesetDigestForFiles(
  files: readonly { name: string; digest: string; sizeBytes: number }[],
): string {
  const hash = createHash("sha256");
  const sorted = [...files].sort((a, b) => a.name.localeCompare(b.name));
  for (const file of sorted) hash.update(`${file.name}:${file.digest}:${file.sizeBytes}\n`);
  return hash.digest("hex");
}

/** Directory names a scan never descends into: staging bytes are not indexed as weights. */
const SKIPPED_DIR_NAMES = [STAGED_DIR_NAME, "manifests"];

/** Stream a file's sha256 hex digest; used only for loose files an engine cannot describe. */
export async function hashFile(path: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  try {
    for await (const chunk of createReadStream(path, { signal })) {
      hash.update(chunk);
    }
  } catch {
    throw new LocalAiError("LOCAL_AI_FAILED");
  }
  return hash.digest("hex");
}

interface ScannedFile {
  path: string;
  sizeBytes: number;
  /** Set when the basename already is a sha256 hex digest (Ollama blob layout). */
  blobDigest?: string;
}

/** The digest a 64-hex-char basename already states, lowercased; undefined for ordinary names. */
function blobDigestOf(path: string): string | undefined {
  const name = basename(path);
  return /^[0-9a-f]{64}$/i.test(name) ? name.toLowerCase() : undefined;
}

/**
 * Walk one store root collecting files (bounded entry count; directory symlinks are never
 * followed, so a store linking a parent back into itself cannot loop the walk — but *file*
 * symlinks are followed, since a content-addressed bundle links its model files to blobs
 * under the same root and those targets' bytes are the directory's fileset content). The
 * `incomplete/` staging area and Ollama `manifests/` metadata are skipped entirely: staged
 * bytes are never runnable weights, and manifests are descriptors whose digests the adapter
 * listing already supplies — hashing a manifest JSON would fabricate a weights entry.
 */
async function scanRootFiles(
  root: string,
  signal: AbortSignal | undefined,
  capEntries = 10_000,
): Promise<ScannedFile[]> {
  const files: ScannedFile[] = [];
  const pending: string[] = [root];
  let seen = 0;
  while (pending.length > 0) {
    if (signal?.aborted) throw new LocalAiError("LOCAL_AI_FAILED");
    const directory = pending.pop();
    if (directory === undefined) break;
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      seen += 1;
      if (seen > capEntries) return files;
      const entryPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIR_NAMES.includes(entry.name)) pending.push(entryPath);
      } else if (entry.isFile()) {
        const sizeBytes = await lstat(entryPath)
          .then((stats) => stats.size)
          .catch(() => undefined);
        if (sizeBytes !== undefined) {
          files.push({ path: entryPath, sizeBytes, blobDigest: blobDigestOf(entryPath) });
        }
      } else if (entry.isSymbolicLink()) {
        // A linked file's target bytes are this directory's content (see the scan contract
        // above); a link to a directory or a dangling link contributes nothing.
        const target = await stat(entryPath).catch(() => undefined);
        if (target?.isFile()) {
          files.push({
            path: entryPath,
            sizeBytes: target.size,
            blobDigest: blobDigestOf(entryPath),
          });
        }
      }
    }
  }
  return files;
}

/** Whether a scanned file plausibly is `model`'s bytes: its name mentions the model id/name. */
function fileMatchesModel(path: string, model: ModelInfo): boolean {
  const base = basename(path);
  const needles = [model.modelId, model.name].filter(
    (needle): needle is string => needle !== undefined,
  );
  return needles.some((needle) => base.includes(needle) || needle.includes(base));
}

/**
 * Patch an adapter-listed model to a path under its scanned root. Heuristics, in order, all
 * honest about being guesses at location only (identity always comes from `model.digest`):
 * the engine's own `storePath`; a blob file named by the digest; a same-size file whose name
 * matches the model; or a uniquely-sized file. Returns "" when nothing plausibly matches.
 */
function locateModelFile(model: ModelInfo, digest: string, files: ScannedFile[]): string {
  if (model.storePath) return model.storePath;
  const byBlob = files.find((file) => file.blobDigest === digest.toLowerCase());
  if (byBlob) return byBlob.path;
  const sameSize = files.filter(
    (file) => model.sizeBytes !== undefined && file.sizeBytes === model.sizeBytes,
  );
  const byName = sameSize.find((file) => fileMatchesModel(file.path, model));
  if (byName) return byName.path;
  const only = sameSize.length === 1 ? sameSize[0] : undefined;
  return only?.path ?? "";
}

/** Options for {@link indexEngineStores}. */
export interface IndexEngineStoresOptions {
  adapters: Record<EngineId, EngineAdapter>;
  roots: StoreRootInfo[];
  signal?: AbortSignal;
}

/** Dedupe key: `(engine, path)` for located bytes; digest + model id when no path was located. */
function entryKey(engine: EngineId, path: string, digest: string, modelId?: string): string {
  if (path) return `${engine}\0${path}`;
  return `${engine}\0\0${digest}\0${modelId ?? ""}`;
}

type AddDigestEntry = (entry: DigestEntry) => DigestEntry;
type HashOf = (path: string) => Promise<string>;

/**
 * Build the digest index over every readable engine store. Adapter listings are isolated (one
 * engine throwing yields no entries for it, never a rejected index). Collisions on
 * `(engine, path)` merge references and keep the first — adapter-exposed — digest; a
 * repository directory an adapter already described therefore keeps that digest in the index
 * while its computed fileset digest is still recorded in `filesetDigests`.
 */
export async function indexEngineStores(options: IndexEngineStoresOptions): Promise<DigestIndex> {
  const { adapters, roots, signal } = options;
  const entriesByKey = new Map<string, DigestEntry>();
  const hashCache = new Map<string, string>();
  const filesetDigests = new Map<string, string>();

  const addEntry = (entry: DigestEntry): DigestEntry => {
    const key = entryKey(entry.engine, entry.path, entry.digest, entry.modelId);
    const existing = entriesByKey.get(key);
    if (!existing) {
      const stored = { ...entry, refs: [...entry.refs] };
      entriesByKey.set(key, stored);
      return stored;
    }
    for (const ref of entry.refs) {
      if (!existing.refs.includes(ref)) existing.refs.push(ref);
    }
    existing.modelId ??= entry.modelId;
    return existing;
  };

  const hashOf = async (path: string): Promise<string> => {
    const cached = hashCache.get(path);
    if (cached !== undefined) return cached;
    const digest = await hashFile(path, signal);
    hashCache.set(path, digest);
    return digest;
  };

  // Scan every readable root once; the inventory patches adapter entries and feeds loose hashing.
  const scannedByEngine = await scanEngineRoots(roots, signal);
  await addAdapterEntries(adapters, scannedByEngine, signal, addEntry);
  await addLooseEntries(scannedByEngine, entriesByKey, hashOf);
  await addFilesetEntries(scannedByEngine, entriesByKey, filesetDigests, hashOf, addEntry);

  const byDigest = new Map<string, DigestEntry[]>();
  for (const entry of entriesByKey.values()) {
    const group = byDigest.get(entry.digest) ?? [];
    group.push(entry);
    byDigest.set(entry.digest, group);
  }
  return { byDigest, filesetDigests };
}

/** Scan every readable root once, pooling files per engine. */
async function scanEngineRoots(
  roots: StoreRootInfo[],
  signal: AbortSignal | undefined,
): Promise<Map<EngineId, ScannedFile[]>> {
  const scannedByEngine = new Map<EngineId, ScannedFile[]>();
  for (const rootInfo of roots) {
    if (!rootInfo.root) continue;
    const files = await scanRootFiles(rootInfo.root, signal);
    const existing = scannedByEngine.get(rootInfo.engine) ?? [];
    scannedByEngine.set(rootInfo.engine, [...existing, ...files]);
  }
  return scannedByEngine;
}

/** Pass 1: engine-exposed digests are authoritative; listings are isolated per adapter. */
async function addAdapterEntries(
  adapters: Record<EngineId, EngineAdapter>,
  scannedByEngine: Map<EngineId, ScannedFile[]>,
  signal: AbortSignal | undefined,
  addEntry: AddDigestEntry,
): Promise<void> {
  for (const adapter of Object.values(adapters)) {
    if (!adapter) continue;
    const models = await adapter.list(signal).catch(() => []);
    const files = scannedByEngine.get(adapter.id) ?? [];
    for (const model of models) {
      if (!model.digest) continue;
      const path = locateModelFile(model, model.digest, files);
      const scanned = files.find((file) => file.path === path);
      addEntry({
        digest: model.digest,
        engine: model.engine,
        path,
        sizeBytes: model.sizeBytes ?? scanned?.sizeBytes ?? 0,
        modelId: model.modelId,
        refs: [`${model.engine}:${model.modelId}`],
      });
    }
  }
}

/** Pass 2: loose files no engine described — blobs by filename, everything else hashed. */
async function addLooseEntries(
  scannedByEngine: Map<EngineId, ScannedFile[]>,
  entriesByKey: Map<string, DigestEntry>,
  hashOf: HashOf,
): Promise<void> {
  for (const [engine, files] of scannedByEngine) {
    for (const file of files) {
      if (entriesByKey.has(entryKey(engine, file.path, ""))) continue;
      const digest = file.blobDigest ?? (await hashOf(file.path).catch(() => undefined));
      if (digest === undefined) continue;
      entriesByKey.set(entryKey(engine, file.path, digest), {
        digest,
        engine,
        path: file.path,
        sizeBytes: file.sizeBytes,
        refs: [],
      });
    }
  }
}

/** Repository directories: a fileset digest over sorted `relpath:sha256:size` lines. */
async function addFilesetEntries(
  scannedByEngine: Map<EngineId, ScannedFile[]>,
  entriesByKey: Map<string, DigestEntry>,
  filesetDigests: Map<string, string>,
  hashOf: HashOf,
  addEntry: AddDigestEntry,
): Promise<void> {
  for (const [engine, files] of scannedByEngine) {
    const byDirectory = new Map<string, ScannedFile[]>();
    for (const file of files) {
      const directory = dirname(file.path);
      const group = byDirectory.get(directory) ?? [];
      group.push(file);
      byDirectory.set(directory, group);
    }
    for (const [directory, group] of byDirectory) {
      if (!group.some((file) => file.path.endsWith(".safetensors"))) continue;
      const included = group.filter((file) =>
        FILESET_EXTENSIONS.includes(extname(file.path).toLowerCase()),
      );
      const counted: { name: string; digest: string; sizeBytes: number }[] = [];
      let sizeBytes = 0;
      let complete = true;
      for (const file of included) {
        const digest = file.blobDigest ?? (await hashOf(file.path).catch(() => undefined));
        if (digest === undefined) {
          complete = false;
          break;
        }
        counted.push({ name: basename(file.path), digest, sizeBytes: file.sizeBytes });
        sizeBytes += file.sizeBytes;
      }
      if (!complete) continue;
      const filesetDigest = filesetDigestForFiles(counted);
      filesetDigests.set(directory, filesetDigest);
      const existing = entriesByKey.get(entryKey(engine, directory, filesetDigest));
      addEntry({
        digest: filesetDigest,
        engine,
        path: directory,
        sizeBytes,
        refs: existing ? [...existing.refs] : [],
      });
    }
  }
}

/** What an import of an already-indexed digest into a target engine would cost in new bytes. */
export interface ImportPlan {
  found: boolean;
  sourceEngine?: EngineId;
  sourcePath?: string;
  addedBytes: number;
  crossFilesystem: boolean;
  requiresCopy: boolean;
  /** Set when the digest exists but this target may not import it (e.g. Hipfire byte-identity). */
  refused?: string;
}

/** Options for {@link planImport}; `sameFilesystem` is injectable for tests and odd mounts. */
export interface PlanImportRequest {
  digest: string;
  targetEngine: EngineId;
  targetRoot?: string;
  /** Format of the source variant when the caller knows it (Hipfire byte-identity rule). */
  sourceFormat?: string;
  sameFilesystem?: (a: string, b: string) => Promise<boolean>;
}

/**
 * Plan importing `digest` into `targetEngine` from an indexed copy. Added-bytes rule, measured
 * honestly rather than promised: vLLM/custom-image targets bind-mount the existing bytes, so
 * same-filesystem costs 0 and cross-filesystem costs the full copy; docker-model-runner and
 * ollama keep their own stores, so they always cost (and `requiresCopy`) the full size;
 * hipfire imports only byte-identical bytes — a source that is not already hipfire's (or a
 * known non-hipfire format) is refused with `format-not-identical`. No entry → `found: false`.
 */
export async function planImport(
  index: DigestIndex,
  request: PlanImportRequest,
): Promise<ImportPlan> {
  const notFound: ImportPlan = {
    found: false,
    addedBytes: 0,
    crossFilesystem: false,
    requiresCopy: false,
  };
  const entries = entriesForDigest(index, request.digest);
  if (entries.length === 0) return notFound;

  const refused: ImportPlan = { ...notFound, refused: "format-not-identical" };
  if (
    request.targetEngine === "hipfire" &&
    request.sourceFormat !== undefined &&
    request.sourceFormat !== "hipfire"
  ) {
    return refused;
  }
  const pool =
    request.targetEngine === "hipfire"
      ? entries.filter((entry) => entry.engine === "hipfire")
      : entries;
  if (pool.length === 0) return refused;

  const source = pickImportSource(pool, request.targetEngine);
  if (!source) return notFound;

  let crossFilesystem = false;
  if (request.targetRoot && source.path) {
    const check = request.sameFilesystem ?? sameFilesystem;
    try {
      crossFilesystem = !(await check(source.path, request.targetRoot));
    } catch {
      crossFilesystem = true;
    }
  }

  const ownStoreCopies =
    request.targetEngine === "docker-model-runner" || request.targetEngine === "ollama";
  const alreadyThere = source.engine === request.targetEngine;
  const requiresCopy = alreadyThere ? false : ownStoreCopies || crossFilesystem;
  let addedBytes = 0;
  if (!alreadyThere && requiresCopy) addedBytes = source.sizeBytes;

  return {
    found: true,
    sourceEngine: source.engine,
    sourcePath: source.path || undefined,
    addedBytes,
    crossFilesystem,
    requiresCopy,
  };
}

/**
 * Entries naming one digest. A directory an adapter described under its own digest (e.g. DMR's
 * manifest digest for its extracted bundle) shadows its fileset entry in `byDigest`; the
 * fileset digest still names that directory, so a fileset lookup resolves through it.
 */
function entriesForDigest(index: DigestIndex, digest: string): DigestEntry[] {
  const direct = index.byDigest.get(digest) ?? [];
  if (direct.length > 0 || index.filesetDigests === undefined) return direct;
  const dirs: string[] = [];
  for (const [directory, filesetDigest] of index.filesetDigests) {
    if (filesetDigest === digest) dirs.push(directory);
  }
  if (dirs.length === 0) return direct;
  return [...index.byDigest.values()].flat().filter((entry) => dirs.includes(entry.path));
}

/**
 * Choose the import source among copies of one digest: prefer a copy already in the target
 * engine (no bytes added), else the first located copy, else the first entry even when its
 * path was never located.
 */
function pickImportSource(entries: DigestEntry[], targetEngine: EngineId): DigestEntry | undefined {
  const withPath = entries.filter((entry) => entry.path.length > 0);
  const sameEngine = withPath.find((entry) => entry.engine === targetEngine);
  return sameEngine ?? withPath[0] ?? entries[0];
}

/** Result of {@link dropReference}: the new index, plus entries whose last reference went. */
export interface DropReferenceResult {
  index: DigestIndex;
  orphaned: DigestEntry[];
}

/**
 * Drop one reference id from every entry (immutably: the input index is untouched). Entries
 * whose refs became empty are returned as `orphaned` and removed from the new index — their
 * bytes are removable only then, while any surviving reference keeps protecting them.
 */
export function dropReference(index: DigestIndex, refId: string): DropReferenceResult {
  const byDigest = new Map<string, DigestEntry[]>();
  const orphaned: DigestEntry[] = [];
  for (const [digest, entries] of index.byDigest) {
    const kept: DigestEntry[] = [];
    for (const entry of entries) {
      if (!entry.refs.includes(refId)) {
        kept.push({ ...entry, refs: [...entry.refs] });
        continue;
      }
      const refs = entry.refs.filter((ref) => ref !== refId);
      const updated = { ...entry, refs };
      if (refs.length === 0) orphaned.push(updated);
      else kept.push(updated);
    }
    if (kept.length > 0) byDigest.set(digest, kept);
  }
  return {
    index: { byDigest, filesetDigests: new Map(index.filesetDigests) },
    orphaned,
  };
}
