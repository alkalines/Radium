import { spawn } from "node:child_process";
import { cp, mkdtemp, opendir, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  skillInstallArgs,
  skillNameSchema,
  WORKER_SKILL_INSTALL_OUTPUT_BYTES,
  WORKER_SKILL_TIMEOUT_MS,
  WORKER_EDIT_OUTPUT_BYTES,
  type SkillInstall,
  type WorkerSkillResult,
} from "contracts/worker/tasks";
import { BoundedOutput } from "../bash/service";
import {
  ensureSkillFolder,
  readConfinedText,
  skillBase,
  skillExists,
  skillRoot,
  skillSources,
} from "./paths";
import { catalogEntry } from "./read";

/** Run only a verified npx invocation. A staging home keeps lockfiles and config out of the destination. */
async function runInstaller(executable: string, args: string[], stage: string) {
  const output = new BoundedOutput(WORKER_SKILL_INSTALL_OUTPUT_BYTES);
  const child = spawn(executable, args, {
    cwd: stage,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH,
      HOME: stage,
      USERPROFILE: stage,
      XDG_CONFIG_HOME: join(stage, ".config"),
      DISABLE_TELEMETRY: process.env.DISABLE_TELEMETRY,
      DO_NOT_TRACK: process.env.DO_NOT_TRACK,
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => output.append(chunk));
  }
  const done = Promise.withResolvers<boolean>();
  child.once("error", () => done.resolve(false));
  child.once("close", (code) => done.resolve(code === 0));
  const timer = setTimeout(() => {
    if (child.pid && process.platform !== "win32") {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    } else child.kill("SIGKILL");
    done.resolve(false);
  }, WORKER_SKILL_TIMEOUT_MS.install_skill);
  try {
    return { success: await done.promise, output: output.text() };
  } finally {
    clearTimeout(timer);
  }
}

/** Reject links and special files before copying anything into the real skills tree. */
async function validateTree(directory: string) {
  const queue = [directory];
  let count = 0;
  for (const path of queue) {
    for await (const entry of await opendir(path)) {
      if (++count > 10000) throw new Error("SKILL_TOO_LARGE");
      if (entry.isDirectory()) queue.push(join(path, entry.name));
      else if (!entry.isFile()) throw new Error("UNSAFE_SKILL_FILE");
    }
  }
}

async function stagedSkills(stage: string, operation: SkillInstall) {
  const staged = new Map<string, string>();
  for (const sourceId of skillSources[operation.scope]) {
    if (sourceId === ".claude") continue;
    const root = await skillRoot(stage, sourceId).catch(() => null);
    if (!root) continue;
    for await (const entry of await opendir(root)) {
      const name = skillNameSchema.parse(entry.name);
      if (!entry.isDirectory() || (operation.name && name !== operation.name) || staged.size >= 512)
        throw new Error("INVALID_INSTALL");
      const folder = join(root, name);
      await validateTree(folder);
      const source = await readConfinedText(folder, "SKILL.md", WORKER_EDIT_OUTPUT_BYTES);
      if (!catalogEntry({ scope: operation.scope, sourceId, name, resources: [] }, source))
        throw new Error("INVALID_SKILL");
      staged.set(name, folder);
    }
  }
  return staged;
}

/** Only a signed operation and matching server argv may reach this executor. */
export async function installSkill(
  operation: SkillInstall,
  args: string[],
  directory: string,
  options: { home?: string; executable?: string } = {},
): Promise<WorkerSkillResult> {
  if (JSON.stringify(args) !== JSON.stringify(skillInstallArgs(operation)))
    return { ok: false, code: "INPUT_INVALID" };
  const base = await skillBase(operation.scope, directory, options.home);
  const stage = await mkdtemp(join(tmpdir(), "radium-install-"));
  try {
    const result = await runInstaller(options.executable ?? "npx", args, stage);
    if (!result.success) return { ok: false, code: "INSTALL_FAILED" };
    const staged = await stagedSkills(stage, operation);
    if (!staged.size) return { ok: false, code: "SKILL_MISSING" };
    for (const source of skillSources[operation.scope]) {
      const root = await skillRoot(base, source).catch(() => null);
      if (!root) continue;
      for (const name of staged.keys()) {
        if (await skillExists(join(root, name))) return { ok: false, code: "SKILL_EXISTS" };
      }
    }
    let root = base;
    const parts =
      operation.scope === "user" ? [".config", "agents", "skills"] : [".agents", "skills"];
    for (const part of parts) root = await ensureSkillFolder(root, part);
    const pending = await mkdtemp(join(root, ".radium-install-"));
    try {
      for (const [name, folder] of staged) {
        await cp(folder, join(pending, name), {
          recursive: true,
          force: false,
          errorOnExist: true,
        });
      }
      for (const name of staged.keys()) {
        const target = join(root, name);
        if (await skillExists(target)) return { ok: false, code: "SKILL_EXISTS" };
        await rename(join(pending, name), target);
      }
    } finally {
      await rm(pending, { recursive: true, force: true });
    }
    return { ok: true, tool: "install_skill", names: [...staged.keys()], output: result.output };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
