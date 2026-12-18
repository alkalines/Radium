import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { listTrash, moveSkill } from "./trash";
import { discoverHostSkills } from "./read";

it("restores the original user root without overwriting a replacement or following a trash link", async () => {
  const base = await mkdtemp(join(tmpdir(), "radium-move-"));
  const root = join(base, ".config/agents/skills");
  const folder = join(root, "test");
  const operation = {
    tool: "trash_skill",
    scope: "user",
    sourceId: ".config/agents",
    name: "test",
  } as const;
  try {
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "SKILL.md"), "---\nname: test\ndescription: hello\n---\ntext");
    await writeFile(join(folder, "data"), "original");
    const trash = join(root, ".radium-trash");
    await symlink(base, trash);
    await expect(moveSkill(base, operation)).rejects.toThrow();
    await rm(trash);
    expect(await moveSkill(base, operation)).toMatchObject({ ok: true });
    expect(await discoverHostSkills(base, "user")).toEqual([]);
    expect(await moveSkill(base, operation)).toMatchObject({ ok: false, code: "SKILL_MISSING" });
    const [entry] = await listTrash(base, "user");
    if (!entry) throw new Error("missing trash entry");
    const restore = { ...entry, tool: "restore_skill" as const };
    await mkdir(folder);
    expect(await moveSkill(base, restore)).toMatchObject({ ok: false, code: "SKILL_EXISTS" });
    await rm(folder, { recursive: true });
    expect(await moveSkill(base, restore)).toMatchObject({ ok: true });
    expect(await readFile(join(folder, "data"), "utf8")).toBe("original");
    expect(await listTrash(base, "user")).toEqual([]);
    expect(await discoverHostSkills(base, "user")).toMatchObject([
      { name: "test", sourceId: ".config/agents" },
    ]);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
