import { opendir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import { skillDocumentSchema, type SkillCatalogEntry } from "contracts/worker/skills";
import {
  WORKER_EDIT_OUTPUT_BYTES,
  WORKER_SKILL_TIMEOUT_MS,
  WORKER_SEALED_RESULT_PLAINTEXT_BYTES,
  skillNameSchema,
  skillResourceSchema,
  workerSkillResultSchema,
  type SkillReadOperation,
  type WorkerSkillResult,
} from "contracts/worker/tasks";
import { resolveWorkerEditPath } from "../edit/path-policy";
import { initialInstructions, readConfinedText, skillBase, skillRoot, skillSources } from "./paths";

const documentSchema = skillDocumentSchema((header) =>
  parse(header, { maxAliasCount: 0, logLevel: "error" }),
);

/** Only validated headers enter discovery. File contents stay on the Worker. */
export function catalogEntry(
  location: Omit<SkillCatalogEntry, "description">,
  source: string,
): SkillCatalogEntry | undefined {
  const parsed = documentSchema.safeParse(source);
  if (!parsed.success || parsed.data.name !== location.name) return;
  return { ...location, description: parsed.data.description };
}

/** No unbounded recursive listing or traversal of directory link cycles. */
async function inventory(directory: string, deadline: number) {
  const queue = ["assets", "references", "scripts"];
  const resources: string[] = [];
  let visited = 0;
  while (queue.length && resources.length < 256 && visited < 1024) {
    const path = queue.shift();
    if (!path) break;
    const folder = await resolveWorkerEditPath(directory, path, "directory").catch(() => null);
    if (!folder?.exists) continue;
    const entries = await opendir(folder.absolutePath).catch(() => null);
    if (!entries) continue;
    for await (const item of entries) {
      if (++visited > 1024 || resources.length >= 256 || Date.now() >= deadline)
        return resources.sort();
      const child = `${path}/${item.name}`;
      if (!skillResourceSchema.safeParse(child).success) continue;
      if (item.isDirectory()) queue.push(child);
      else if (item.isFile()) resources.push(child);
      else if (item.isSymbolicLink()) {
        const target = await resolveWorkerEditPath(directory, child).catch(() => null);
        if (target?.exists) resources.push(child);
      }
    }
  }
  return resources.sort();
}

async function skillDirectory(root: string, name: string) {
  const path = join(root, skillNameSchema.parse(name));
  const resolved = await resolveWorkerEditPath(root, path, "directory");
  // An alias must not expose a different or trashed skill under the requested name.
  if (!resolved.exists || (await realpath(path)) !== path) throw new Error("INVALID_SKILL");
  return path;
}

async function discoverEntry(
  root: string,
  location: Omit<SkillCatalogEntry, "description" | "resources">,
  deadline: number,
) {
  const directory = await skillDirectory(root, location.name);
  const source = await readConfinedText(directory, "SKILL.md", WORKER_EDIT_OUTPUT_BYTES);
  const entry = catalogEntry({ ...location, resources: [] }, source);
  if (!entry) return;
  entry.resources = await inventory(directory, deadline);
  return entry;
}

/** Settings callers use this metadata-only path, never initialInstructions. */
export async function discoverHostSkills(base: string, scope: SkillReadOperation["scope"]) {
  const deadline = Date.now() + WORKER_SKILL_TIMEOUT_MS.discover_skills;
  const entries = new Map<string, SkillCatalogEntry>();
  let remaining = WORKER_SEALED_RESULT_PLAINTEXT_BYTES - 1024;
  for (const sourceId of skillSources[scope]) {
    const root = await skillRoot(base, sourceId).catch(() => null);
    if (!root) continue;
    const dir = await opendir(root).catch(() => null);
    if (!dir) continue;
    const names: string[] = [];
    for await (const item of dir) {
      if (names.length >= 1024 || Date.now() >= deadline) break;
      if (item.isDirectory() && skillNameSchema.safeParse(item.name).success) names.push(item.name);
    }
    for (const name of names.sort()) {
      if (entries.size >= 512 || Date.now() >= deadline) break;
      if (entries.has(name)) continue;
      const entry = await discoverEntry(root, { scope, sourceId, name }, deadline).catch(
        () => null,
      );
      if (!entry) continue;
      const bytes = Buffer.byteLength(JSON.stringify(entry)) + 1;
      if (bytes > remaining) continue;
      remaining -= bytes;
      entries.set(name, entry);
    }
  }
  return [...entries.values()];
}

/** Preserve guidance even when the inventory would overflow the sealed envelope. */
export function discoveryResult(
  skills: SkillCatalogEntry[],
  instructions?: string,
): WorkerSkillResult {
  const result = {
    ok: true,
    tool: "discover_skills",
    skills: [] as SkillCatalogEntry[],
    instructions,
  } as const;
  let remaining = WORKER_SEALED_RESULT_PLAINTEXT_BYTES - Buffer.byteLength(JSON.stringify(result));
  if (remaining < 0) return { ok: true, tool: "discover_skills", skills };
  for (const entry of skills) {
    const bytes = Buffer.byteLength(JSON.stringify(entry)) + 1;
    if (bytes > remaining || result.skills.length >= 512) break;
    result.skills.push(entry);
    remaining -= bytes;
  }
  return result;
}

export type GuestSkillReader = (
  sessionId: string,
  directory: string,
  operation: SkillReadOperation,
) => Promise<WorkerSkillResult>;

/** Called only after checking the signed grant and its scope. Never fall back from guest to host. */
export async function executeSkillRead(
  operation: SkillReadOperation,
  target: {
    directory: string;
    sessionId: string;
    sandbox: boolean;
    guest?: GuestSkillReader;
    home?: string;
  },
): Promise<WorkerSkillResult> {
  if (
    operation.tool === "read_skill_resource" &&
    operation.scope === "project" &&
    operation.sourceId === ".config/agents"
  ) {
    return { ok: false, code: "SKILL_UNAVAILABLE" };
  }
  if (operation.scope === "project" && target.sandbox) {
    if (!target.guest) return { ok: false, code: "SANDBOX_UNAVAILABLE" };
    return target.guest(target.sessionId, target.directory, operation);
  }
  const base = await skillBase(operation.scope, target.directory, target.home);
  if (operation.tool === "discover_skills") {
    const [skills, instructions] = await Promise.all([
      discoverHostSkills(base, operation.scope),
      initialInstructions(base, operation.scope),
    ]);
    return discoveryResult(skills, instructions);
  }
  const root = await skillRoot(base, operation.sourceId);
  const directory = await skillDirectory(root, operation.name);
  const source = await readConfinedText(directory, "SKILL.md", WORKER_EDIT_OUTPUT_BYTES);
  const document = documentSchema.safeParse(source);
  if (!document.success || document.data.name !== operation.name)
    return { ok: false, code: "SKILL_UNAVAILABLE" };
  const content = operation.resource
    ? await readConfinedText(directory, operation.resource, WORKER_EDIT_OUTPUT_BYTES)
    : source;
  return workerSkillResultSchema.parse({
    ok: true,
    tool: operation.tool,
    skillDirectory: directory,
    content,
  });
}
