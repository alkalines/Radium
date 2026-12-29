import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { WORKER_INSTRUCTION_BYTES } from "contracts/worker/tasks";
import type { SkillCatalogEntry } from "contracts/worker/skills";
import { isWithinRoot, resolveWorkerEditPath } from "../edit/path-policy";

/** User scope always belongs to the Worker. Sandbox projects resolve inside the guest. */
export async function skillBase(scope: "user" | "project", directory: string, home = homedir()) {
  const path = scope === "user" ? home : directory;
  if (!isAbsolute(path)) throw new Error("INVALID_SKILL_ROOT");
  const base = await realpath(path);
  if (!(await stat(base)).isDirectory()) throw new Error("INVALID_SKILL_ROOT");
  return base;
}

export const skillSources = {
  project: [".agents", ".claude"],
  user: [".agents", ".config/agents", ".claude"],
} as const;

/** Even a dangling link occupies the destination. Only ENOENT means it is free. */
export async function skillExists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

/** Create one fixed subdirectory at a time, never through a redirected parent. */
export async function ensureSkillFolder(root: string, part: string) {
  const path = join(root, part);
  const checked = await resolveWorkerEditPath(root, part, "directory");
  if (!checked.exists) await mkdir(path, { mode: 0o700 });
  if ((await realpath(path)) !== path) throw new Error("INVALID_SKILL_ROOT");
  return path;
}

/** Keep a named root narrower than the whole home or checkout, even through parent links. */
export async function skillRoot(base: string, sourceId: SkillCatalogEntry["sourceId"]) {
  const root = join(base, sourceId, "skills");
  const resolved = await resolveWorkerEditPath(base, root, "directory");
  if (!resolved.exists || (await realpath(root)) !== root) throw new Error("INVALID_SKILL_ROOT");
  return root;
}

/** Open a single regular file within a canonical root. Guidance may use a UTF-8 prefix. */
export async function readConfinedText(
  root: string,
  path: string,
  limit: number,
  truncate = false,
) {
  const checked = await resolveWorkerEditPath(root, path);
  if (!checked.exists) throw new Error("SKILL_FILE_MISSING");
  const file = await realpath(checked.absolutePath);
  if (!isWithinRoot(relative(root, file))) throw new Error("INVALID_SKILL_PATH");
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || (!truncate && info.size > limit)) throw new Error("INVALID_SKILL_FILE");
    const buffer = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > limit && !truncate) throw new Error("SKILL_FILE_TOO_LARGE");
    return new TextDecoder("utf-8", { fatal: true }).decode(
      buffer.subarray(0, Math.min(limit, length)),
      { stream: length > limit },
    );
  } finally {
    await handle.close();
  }
}

/** User access is for the two named files, not arbitrary symlink targets in the home. */
export async function initialInstructions(base: string, scope: "user" | "project") {
  const paths = scope === "user" ? [".agents/AGENTS.md", ".codex/AGENTS.md"] : ["AGENTS.md"];
  for (const path of paths) {
    try {
      const file = join(base, path);
      if (scope === "user" && (await realpath(file)) !== file) continue;
      const text = await readConfinedText(base, file, WORKER_INSTRUCTION_BYTES, true);
      if (text.trim()) return text;
    } catch {
      // Missing, unreadable or escaping files do not prevent a fallback.
    }
  }
  return undefined;
}
