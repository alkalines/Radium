import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { skillInstallArgs, WORKER_SKILL_INSTALL_OUTPUT_BYTES } from "contracts/worker/tasks";
import { installSkill } from "./install";
import { discoverHostSkills, executeSkillRead } from "./read";

it("installs scoped copies from fixed argv, bounds CLI output and preserves both user locations", async () => {
  const home = await mkdtemp(join(tmpdir(), "radium-install-test-"));
  try {
    const executable = join(home, "fake-npx");
    await writeFile(
      executable,
      `#!/bin/sh
set -eu
case "$*" in
  "--yes skills@1.11.0 add owner/repo@v1.0.0 --skill demo -a universal --copy -g -y") folder="$HOME/.config/agents/skills/demo";;
  "--yes skills@1.11.0 add owner/repo -a universal --copy -y") folder=".agents/skills/demo";;
  *) exit 1;;
esac
mkdir -p "$folder"
printf '%s\\n' '---' 'name: demo' 'description: cli' '---' 'body' > "$folder/SKILL.md"
printf '%040000d' 0
`,
      { mode: 0o700 },
    );
    const user = {
      tool: "install_skill",
      scope: "user",
      name: "demo",
      source: "owner/repo@v1.0.0",
    } as const;
    const args = skillInstallArgs(user);
    const options = { home, executable };
    expect(await installSkill(user, [...args, "--all"], home, options)).toEqual({
      ok: false,
      code: "INPUT_INVALID",
    });
    const result = await installSkill(user, args, home, options);
    if (!result.ok || result.tool !== "install_skill") throw new Error("expected installation");
    expect(result.output.length).toBe(WORKER_SKILL_INSTALL_OUTPUT_BYTES);
    expect(await discoverHostSkills(home, "user")).toMatchObject([
      { name: "demo", sourceId: ".config/agents" },
    ]);
    const target = { directory: home, sessionId: "id", sandbox: true, home };
    expect(
      await executeSkillRead(
        { tool: "read_skill_resource", sourceId: ".config/agents", name: "demo", scope: "user" },
        target,
      ),
    ).toMatchObject({ ok: true, content: expect.stringContaining("body") });
    const primary = join(home, ".agents/skills/demo");
    await mkdir(primary, { recursive: true });
    await writeFile(
      join(primary, "SKILL.md"),
      "---\nname: demo\ndescription: primary\n---\noriginal",
    );
    expect(await discoverHostSkills(home, "user")).toMatchObject([
      { description: "primary", sourceId: ".agents" },
    ]);
    expect(await installSkill(user, args, home, options)).toEqual({
      ok: false,
      code: "SKILL_EXISTS",
    });
    expect(await readFile(join(primary, "SKILL.md"), "utf8")).toContain("original");
    const project = join(home, "repo");
    await mkdir(project);
    const install = { tool: "install_skill", scope: "project", source: "owner/repo" } as const;
    expect(await installSkill(install, skillInstallArgs(install), project, options)).toMatchObject({
      ok: true,
      names: ["demo"],
    });
    expect(await discoverHostSkills(project, "project")).toMatchObject([
      { name: "demo", sourceId: ".agents" },
    ]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
