import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readGuestSkill, readGuestInstructions } from "./guest";
import type { SandboxManager } from "../sandbox/manager";
import { withNestedInstructions } from "./instructions";
import { executeSkillRead, type GuestSkillReader } from "./read";

it("sandbox projects use only guest files while user skills stay on the Worker", async () => {
  const base = await mkdtemp(join(tmpdir(), "radium-targets-"));
  const home = join(base, "home");
  const directory = join(base, "host");
  const guestRoot = join(base, "guest");
  try {
    for (const [root, label] of [
      [directory, "Host"],
      [home, "User"],
      [guestRoot, "Guest"],
    ] as const) {
      const folder = join(root, ".agents/skills/demo");
      await mkdir(join(folder, "references"), { recursive: true });
      await writeFile(
        join(folder, "SKILL.md"),
        `---\nname: demo\ndescription: ${label}\n---\nsecret`,
      );
      await writeFile(join(folder, "references/info"), label);
      await symlink(join(base, "private"), join(folder, "references/outside"));
      await writeFile(join(root, root === home ? ".agents/AGENTS.md" : "AGENTS.md"), label);
    }
    await writeFile(join(base, "private"), "unrelated");
    // Exercise the exact guest helper in a distinct temporary cwd, without a Docker daemon.
    const manager: Pick<SandboxManager, "runExecCapture"> = {
      async runExecCapture(input) {
        const result = spawnSync(input.argv[0] ?? "", input.argv.slice(1), {
          cwd: input.cwd,
          input: input.stdin,
          timeout: input.timeoutMs,
          maxBuffer: input.maxOutputBytes,
        });
        return {
          exitCode: result.status,
          stdout: result.stdout,
          stderr: result.stderr,
          timedOut: false,
          truncated: false,
        };
      },
    };
    const guest: GuestSkillReader = async (sessionId, _directory, operation) =>
      readGuestSkill(manager, sessionId, guestRoot, operation);
    for (const root of [guestRoot, directory]) {
      await mkdir(join(root, "sub"));
      await writeFile(join(root, "sub/file"), "contents");
      await writeFile(join(root, "sub/AGENTS.md"), root === guestRoot ? "inside" : "outside");
    }
    const read = { ok: true, output: "contents" } as const;
    const context = { directory, sessionId: "one", sandbox: true, path: "sub/file" };
    expect(await withNestedInstructions(read, context)).toEqual(read);
    expect(
      await withNestedInstructions(read, {
        ...context,
        guest: (session, _dir, path) => readGuestInstructions(manager, session, guestRoot, path),
      }),
    ).toEqual({ ...read, instructions: [{ path: "sub/AGENTS.md", text: "inside" }] });
    const large = { ok: true, output: "\n".repeat(98290) } as const;
    expect(await withNestedInstructions(large, { ...context, sandbox: false })).toEqual(large);
    const target = { sessionId: "one", directory, home, sandbox: true, guest };
    const discovery = { tool: "discover_skills", scope: "project" } as const;
    expect(await executeSkillRead(discovery, { ...target, guest: undefined })).toEqual({
      ok: false,
      code: "SANDBOX_UNAVAILABLE",
    });
    for (const [scope, sandbox, label] of [
      ["project", true, "Guest"],
      ["user", true, "User"],
      ["project", false, "Host"],
    ] as const) {
      const selected = { ...target, sandbox };
      const catalog = await executeSkillRead({ ...discovery, scope }, selected);
      expect(catalog).toMatchObject({
        ok: true,
        instructions: label,
        skills: [{ description: label, resources: ["references/info"] }],
      });
      expect(JSON.stringify(catalog)).not.toContain("secret");
      const read = {
        tool: "read_skill_resource",
        scope,
        sourceId: ".agents",
        name: "demo",
      } as const;
      expect(
        await executeSkillRead({ ...read, resource: "references/info" }, selected),
      ).toMatchObject({ ok: true, content: label });
      const escape = await executeSkillRead(
        { ...read, resource: "references/outside" },
        selected,
      ).catch(() => ({ ok: false }));
      expect(escape.ok).toBe(false);
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
