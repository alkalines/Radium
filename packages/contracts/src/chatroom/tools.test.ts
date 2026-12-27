import { expect, test } from "bun:test";
import { enabledBuiltinToolSets, storedBuiltinToolSets } from "./tools";

test("existing selections inherit skills until an explicit opt-out", () => {
  const enabled = enabledBuiltinToolSets({
    builtinToolSets: ["web_search"],
    disabledBuiltinToolSets: ["question"],
  });
  expect(enabled).toContain("skills");
  const stored = storedBuiltinToolSets(enabled.filter((id) => id !== "skills"));
  expect(stored.disabledBuiltinToolSets).toEqual(["question", "skills"]);
  expect(enabledBuiltinToolSets(stored)).not.toContain("skills");
  expect(enabledBuiltinToolSets(storedBuiltinToolSets(enabled))).toEqual(enabled);
});

test("dashboards stay off until a selection opts in", () => {
  expect(enabledBuiltinToolSets({ builtinToolSets: [] })).not.toContain("dashboards");
  const enabled = enabledBuiltinToolSets({ builtinToolSets: ["dashboards"] });
  expect(enabled).toContain("dashboards");
  expect(storedBuiltinToolSets(enabled).builtinToolSets).toEqual(["dashboards"]);
});
