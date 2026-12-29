import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { initialInstructions, readConfinedText, skillBase, skillRoot } from "./paths";

let home: string;
beforeEach(async () => {
  home = await skillBase("user", "/unused", await mkdtemp(join(tmpdir(), "radium-skills-")));
  await mkdir(join(home, ".agents"));
  await mkdir(join(home, ".codex"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

it("only selects named home guidance, preserving whitespace and fallback order", async () => {
  const primary = join(home, ".agents/AGENTS.md");
  await writeFile(join(home, ".codex/AGENTS.md"), "fallback");
  await writeFile(join(home, "AGENTS.md"), "project");
  await symlink("../AGENTS.md", primary);
  expect(await initialInstructions(home, "user")).toBe("fallback");
  expect(await initialInstructions(home, "project")).toBe("project");
  await rm(primary);
  await writeFile(primary, "  ");
  expect(await initialInstructions(home, "user")).toBe("fallback");
  await writeFile(primary, " primary\n");
  expect(await initialInstructions(home, "user")).toBe(" primary\n");
});

it("rejects redirected skill roots and escaping resources but permits confined links", async () => {
  const root = join(home, ".agents/skills");
  await symlink("../.codex", root);
  await expect(skillRoot(home, ".agents")).rejects.toThrow();
  await rm(root);
  await mkdir(root);
  await writeFile(join(home, "secret"), "secret");
  await writeFile(join(root, "inside"), "a😀");
  await symlink("../../secret", join(root, "escape"));
  await symlink("inside", join(root, "link"));
  await expect(readConfinedText(root, "escape", 64)).rejects.toThrow();
  await expect(readConfinedText(root, "inside", 4)).rejects.toThrow();
  expect(await readConfinedText(root, "link", 4, true)).toBe("a");
  expect(await readConfinedText(root, "link", 5)).toBe("a😀");
});
