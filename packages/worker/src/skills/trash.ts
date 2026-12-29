import { lstat, opendir, realpath, rename } from "node:fs/promises";
import { join } from "node:path";
import {
  skillNameSchema,
  WORKER_EDIT_OUTPUT_BYTES,
  type SkillMutation,
  type WorkerSkillResult,
} from "contracts/worker/tasks";
import { catalogEntry } from "./read";
import { ensureSkillFolder, readConfinedText, skillExists, skillRoot, skillSources } from "./paths";

type MoveSkill = Exclude<SkillMutation, { tool: "install_skill" }>;
type TrashEntry = Omit<Extract<MoveSkill, { tool: "restore_skill" }>, "tool">;
const trash = ".radium-trash";

/** Reconstruct restore handles from disk; no server-side path or skill content is needed. */
export async function listTrash(base: string, scope: MoveSkill["scope"]) {
  const result: TrashEntry[] = [];
  for (const sourceId of skillSources[scope]) {
    const root = await skillRoot(base, sourceId).catch(() => null);
    if (!root) continue;
    const path = join(root, trash);
    if ((await realpath(path).catch(() => null)) !== path) continue;
    const dir = await opendir(path).catch(() => null);
    if (!dir) continue;
    for await (const item of dir) {
      const [name, stamp, ...rest] = item.name.split(".");
      const trashedAt = Number(stamp);
      if (
        !item.isDirectory() ||
        !name ||
        rest.length ||
        !skillNameSchema.safeParse(name).success ||
        !Number.isSafeInteger(trashedAt) ||
        trashedAt <= 0 ||
        String(trashedAt) !== stamp
      )
        continue;
      result.push({ scope, sourceId, name, trashedAt });
      if (result.length === 512) return result;
    }
  }
  return result.sort((a, b) => b.trashedAt - a.trashedAt);
}

/** Move only the signed, validated skill directory; never replace a live or trashed copy. */
export async function moveSkill(base: string, operation: MoveSkill): Promise<WorkerSkillResult> {
  const { scope, sourceId, name } = operation;
  if (scope === "project" && sourceId === ".config/agents")
    return { ok: false, code: "INVALID_SOURCE" };
  const root = await skillRoot(base, sourceId);
  const trashedAt = operation.tool === "trash_skill" ? Date.now() : operation.trashedAt;
  const live = join(root, name);
  const folder = join(root, trash);
  const stored = join(folder, `${name}.${trashedAt}`);
  const restoring = operation.tool === "restore_skill";
  const from = restoring ? stored : live;
  const to = restoring ? live : stored;
  if (restoring && (await realpath(folder)) !== folder)
    return { ok: false, code: "INVALID_SOURCE" };
  if (
    !(await skillExists(from)) ||
    !(await lstat(from)).isDirectory() ||
    (await realpath(from)) !== from
  ) {
    return { ok: false, code: "SKILL_MISSING" };
  }
  const source = await readConfinedText(from, "SKILL.md", WORKER_EDIT_OUTPUT_BYTES);
  if (!catalogEntry({ scope, sourceId, name, resources: [] }, source))
    return { ok: false, code: "INVALID_SKILL" };
  if (!restoring) await ensureSkillFolder(root, trash);
  if (await skillExists(to)) return { ok: false, code: "SKILL_EXISTS" };
  await rename(from, to);
  if (restoring) return { ok: true, tool: "restore_skill", scope, sourceId, name };
  return { ok: true, tool: "trash_skill", scope, sourceId, name, trashedAt };
}
