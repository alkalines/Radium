import { randomUUID } from "node:crypto";
import { lstat, open, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import {
  customImageDeclarationSchema,
  localAiEngineSchema,
  localAiProfileFieldError,
  localAiTuningProfileSchema,
  type CustomImageDeclaration,
  type LocalAiEngine,
  type LocalAiTuningProfile,
} from "contracts/local-ai/profiles";
import type {
  EngineId,
  ModelFacts,
  ResidencyDesired,
  ResidencyPolicy,
  ResidentBudget,
} from "local-ai";
import { z } from "zod";

import { ensurePrivateDirectory, syncDirectory } from "../auth/private-files.js";
import { WorkerProtocolError } from "../protocol.js";

/** Machine-local desired local-AI configuration kept in the Worker state directory. */
export const LOCAL_AI_CONFIG_FILE = "local-ai-config.json";
/** Custom-image declarations mirrored for the `local-ai` custom adapter, which re-reads this file. */
export const LOCAL_AI_CUSTOM_IMAGES_FILE = "custom-images.json";

const FILE_MODE = 0o600;
/** Desired profiles and declarations are operator-sized; refuse rather than grow unbounded. */
const MAX_BYTES = 1024 * 1024;
const SUBJECT = "Local AI configuration";

/** One stored tuning profile: the contracts profile plus the model it binds to (absent = engine-level). */
export interface StoredLocalAiProfile {
  profile: LocalAiTuningProfile;
  modelId?: string;
}

const engineStoreRootEntrySchema = z
  .object({
    engine: localAiEngineSchema,
    storeRoot: z.string().trim().min(1).max(512),
  })
  .strict();

const modelFactsEntrySchema = z
  .object({
    engine: localAiEngineSchema,
    modelId: z.string().trim().min(1).max(256),
    sizeBytes: z.number().int().nonnegative().optional(),
    format: z.string().trim().min(1).max(64).optional(),
    architecture: z.string().trim().min(1).max(128).optional(),
    quantVariant: z.string().trim().min(1).max(128).optional(),
    trainedMaxContext: z.number().int().min(1).max(10_000_000).optional(),
    kvCacheDtype: z.string().trim().min(1).max(32).optional(),
    kv: z
      .object({
        layers: z.number().int().min(1).max(100_000),
        kvHeads: z.number().int().min(1).max(100_000),
        headDim: z.number().int().min(1).max(100_000),
      })
      .strict()
      .optional(),
  })
  .strict();

const localAiConfigFileSchema = z
  .object({
    profiles: z
      .array(
        z
          .object({
            profile: localAiTuningProfileSchema,
            modelId: z.string().trim().min(1).max(256).optional(),
          })
          .strict(),
      )
      .max(1024),
    customImages: z.array(customImageDeclarationSchema).max(256),
    engineStoreRoots: z.array(engineStoreRootEntrySchema).max(32),
    // Optional so config files written before estimate facts existed still load their profiles.
    modelFacts: z.array(modelFactsEntrySchema).max(512).default([]),
  })
  .strict();

type LocalAiConfigFile = z.infer<typeof localAiConfigFileSchema>;

/**
 * Machine-local local-AI desired configuration (`local-ai-config.json` in the state directory):
 * tuning profiles saved by `retune` commands, custom-image declarations saved by `configure`,
 * and per-engine store roots for future pulls. Values are validated against the contracts schemas
 * on load and on every save; an unreadable or invalid file loads as empty and is overwritten by
 * the next save, so a corrupt file never blocks tasks or ACP. Custom declarations are additionally
 * mirrored into `custom-images.json` (the array shape the `local-ai` custom adapter re-reads on
 * every list/detect), merged with any declarations already in that file, because adapters capture
 * their construction-time declaration list and must pick up later `configure` commands. Writes are
 * atomic (temp file, sync, rename) at mode `0600` and serialized. Without a state directory the
 * configuration is in-memory only (tests).
 */
export class LocalAiConfig {
  private writes: Promise<void> = Promise.resolve();

  private constructor(
    private readonly stateDirectory: string | undefined,
    private storedProfiles: StoredLocalAiProfile[],
    private storedCustomImages: CustomImageDeclaration[],
    private readonly storeRoots: Map<LocalAiEngine, string>,
    private storedFacts: ModelFacts[],
  ) {}

  /** Load the configuration from `stateDirectory`, or start empty when absent or invalid. */
  static async open(stateDirectory?: string): Promise<LocalAiConfig> {
    if (!stateDirectory) return new LocalAiConfig(undefined, [], [], new Map(), []);
    try {
      const path = join(stateDirectory, LOCAL_AI_CONFIG_FILE);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_BYTES) {
        return new LocalAiConfig(stateDirectory, [], [], new Map(), []);
      }
      const raw = await readFile(path);
      if (raw.byteLength > MAX_BYTES)
        return new LocalAiConfig(stateDirectory, [], [], new Map(), []);
      const parsed = localAiConfigFileSchema.safeParse(JSON.parse(raw.toString("utf8")));
      if (!parsed.success) return new LocalAiConfig(stateDirectory, [], [], new Map(), []);
      return LocalAiConfig.fromFile(stateDirectory, parsed.data);
    } catch {
      // Missing directory/file and every parse failure degrade to empty desired configuration.
      return new LocalAiConfig(stateDirectory, [], [], new Map(), []);
    }
  }

  private static fromFile(stateDirectory: string, file: LocalAiConfigFile): LocalAiConfig {
    return new LocalAiConfig(
      stateDirectory,
      file.profiles.map((entry) => ({ profile: entry.profile, modelId: entry.modelId })),
      file.customImages,
      new Map(file.engineStoreRoots.map((entry) => [entry.engine, entry.storeRoot])),
      file.modelFacts.map((entry) => ({ ...entry })),
    );
  }

  /** Stored per-model estimate facts (copies), merged into reports across restarts. */
  modelFacts(): ModelFacts[] {
    return this.storedFacts.map((fact) => ({ ...fact }));
  }

  /** Merge estimate facts captured at pull time (invalid entries are dropped, never stored). */
  async saveModelFacts(facts: readonly ModelFacts[]): Promise<void> {
    const byKey = new Map(this.storedFacts.map((fact) => [`${fact.engine}:${fact.modelId}`, fact]));
    for (const fact of facts) {
      const parsed = modelFactsEntrySchema.safeParse(fact);
      if (parsed.success) byKey.set(`${parsed.data.engine}:${parsed.data.modelId}`, parsed.data);
    }
    this.storedFacts = [...byKey.values()].slice(-512);
    await this.persist();
  }

  /** Stored profiles (copies): exact-model entries and engine-level (`modelId` absent) entries. */
  get profiles(): StoredLocalAiProfile[] {
    return this.storedProfiles.map((entry) => ({ ...entry }));
  }

  /** Stored custom-image declarations (copies); secret values are never part of a declaration. */
  get customImages(): CustomImageDeclaration[] {
    return this.storedCustomImages.map((declaration) => ({ ...declaration }));
  }

  /**
   * The stored profile for an engine/model: an exact `(engine, modelId)` entry beats the
   * engine-level entry; `undefined` when neither exists (the engine default then applies).
   */
  profileFor(engine: LocalAiEngine, modelId?: string): LocalAiTuningProfile | undefined {
    if (modelId !== undefined) {
      const exact = this.storedProfiles.find(
        (entry) => entry.profile.engine === engine && entry.modelId === modelId,
      );
      if (exact) return exact.profile;
    }
    return this.storedProfiles.find(
      (entry) => entry.profile.engine === engine && entry.modelId === undefined,
    )?.profile;
  }

  /** Save (or replace) the profile for `(profile.engine, modelId)`; applies at the next (re)start. */
  async saveProfile(profile: LocalAiTuningProfile, modelId?: string): Promise<void> {
    const parsed = localAiTuningProfileSchema.safeParse(profile);
    if (!parsed.success) throw new WorkerProtocolError(`${SUBJECT} profile is invalid`);
    const field = localAiProfileFieldError(parsed.data);
    if (field) throw new WorkerProtocolError(`Invalid tuning profile field: ${field}.`);
    const normalizedModelId =
      modelId !== undefined && modelId.trim().length > 0 ? modelId.trim() : undefined;
    if (normalizedModelId !== undefined && normalizedModelId.length > 256) {
      throw new WorkerProtocolError(`${SUBJECT} profile model is invalid`);
    }
    const entry: StoredLocalAiProfile =
      normalizedModelId === undefined
        ? { profile: parsed.data }
        : { profile: parsed.data, modelId: normalizedModelId };
    this.storedProfiles = [
      ...this.storedProfiles.filter(
        (existing) =>
          existing.profile.engine !== parsed.data.engine || existing.modelId !== normalizedModelId,
      ),
      entry,
    ];
    await this.persist();
  }

  /**
   * Save (or replace by id) a custom-image declaration: it joins this configuration and is merged
   * into `custom-images.json` so the custom adapter serves it on its next list/detect without a
   * Worker restart. Declarations already in that file (for example written by the operator) are
   * preserved unless the saved declaration replaces their id.
   */
  async saveCustomImage(declaration: CustomImageDeclaration): Promise<void> {
    const parsed = customImageDeclarationSchema.safeParse(declaration);
    if (!parsed.success) throw new WorkerProtocolError(`${SUBJECT} custom image is invalid`);
    this.storedCustomImages = [
      ...this.storedCustomImages.filter((existing) => existing.id !== parsed.data.id),
      parsed.data,
    ];
    await this.persist();
    if (this.stateDirectory) await this.writeCustomImagesFile(parsed.data);
  }

  /** Set the store root future pulls for an engine land in (validated before use at pull time). */
  async saveEngineStoreRoot(engine: LocalAiEngine, storeRoot: string): Promise<void> {
    const trimmed = storeRoot.trim();
    if (trimmed.length === 0 || trimmed.length > 512) {
      throw new WorkerProtocolError(`${SUBJECT} store root is invalid`);
    }
    this.storeRoots.set(engine, trimmed);
    await this.persist();
  }

  /** The owner-set store root for an engine's future pulls, when one was configured. */
  engineStoreRoot(engine: LocalAiEngine): string | undefined {
    return this.storeRoots.get(engine);
  }

  /**
   * Desired residency built from stored profiles: per-model policies keyed `"engine:modelId"`
   * (model-specific profiles only — an engine-level residency names no model) and resident
   * budgets keyed by engine.
   */
  residencyDesired(): ResidencyDesired {
    const perModel = new Map<string, ResidencyPolicy>();
    const budgets = new Map<EngineId, ResidentBudget>();
    for (const entry of this.storedProfiles) {
      const { profile } = entry;
      if (entry.modelId !== undefined && profile.residency) {
        perModel.set(`${profile.engine}:${entry.modelId}`, { ...profile.residency });
      }
      if (profile.residentBudget) budgets.set(profile.engine, { ...profile.residentBudget });
    }
    return { perModel, budgets };
  }

  private toFile(): LocalAiConfigFile {
    return {
      profiles: this.storedProfiles.map((entry) =>
        entry.modelId === undefined
          ? { profile: entry.profile }
          : { profile: entry.profile, modelId: entry.modelId },
      ),
      customImages: this.storedCustomImages,
      engineStoreRoots: [...this.storeRoots.entries()].map(([engine, storeRoot]) => ({
        engine,
        storeRoot,
      })),
      modelFacts: this.storedFacts,
    };
  }

  /** Serialize writes so two saves cannot interleave temp files or rename out of order. */
  private persist(): Promise<void> {
    if (!this.stateDirectory) return Promise.resolve();
    const stateDirectory = this.stateDirectory;
    const write = this.writes.then(async () => {
      await ensurePrivateDirectory(stateDirectory);
      await writePrivateJson(join(stateDirectory, LOCAL_AI_CONFIG_FILE), this.toFile());
    });
    this.writes = write.catch(() => undefined);
    return write;
  }

  /** Merge one declaration into `custom-images.json` and write the merged array atomically. */
  private async writeCustomImagesFile(declaration: CustomImageDeclaration): Promise<void> {
    const stateDirectory = this.stateDirectory;
    if (!stateDirectory) return;
    const previous = await readCustomImagesFile(stateDirectory);
    const byId = new Map(previous.map((entry) => [entry.id, entry]));
    byId.set(declaration.id, declaration);
    await writePrivateJson(join(stateDirectory, LOCAL_AI_CUSTOM_IMAGES_FILE), [...byId.values()]);
  }
}

/** Declarations already in `custom-images.json`, tolerantly: a broken file contributes none. */
async function readCustomImagesFile(stateDirectory: string): Promise<CustomImageDeclaration[]> {
  try {
    const path = join(stateDirectory, LOCAL_AI_CUSTOM_IMAGES_FILE);
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_BYTES) return [];
    const raw = await readFile(path);
    if (raw.byteLength > MAX_BYTES) return [];
    const parsed = z
      .array(customImageDeclarationSchema)
      .safeParse(JSON.parse(raw.toString("utf8")));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

/** Atomically replace `path` with `value` as JSON at mode `0600` (temp file, sync, rename). */
async function writePrivateJson(path: string, value: unknown): Promise<void> {
  const directory = join(path, "..");
  const contents = Buffer.from(`${JSON.stringify(value)}\n`, "utf8");
  if (contents.byteLength > MAX_BYTES) throw new WorkerProtocolError(`${SUBJECT} is full`);
  const temporary = join(directory, `.local-ai-${randomUUID()}.tmp`);
  let handle;
  try {
    handle = await open(temporary, "wx", FILE_MODE);
    await handle.chmod(FILE_MODE);
    await handle.writeFile(contents);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporary, path);
    await syncDirectory(directory);
  } catch (error) {
    await handle?.close();
    await unlink(temporary).catch(() => undefined);
    if (error instanceof WorkerProtocolError) throw error;
    throw new WorkerProtocolError(`${SUBJECT} could not be saved`);
  }
}
