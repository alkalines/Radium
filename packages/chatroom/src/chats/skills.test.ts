import { expect, test } from "bun:test";
import type { SkillSourcePort } from "../deps";
import { chatSystemPrompt, skillInstructions } from "./system-prompt";
import { systemSkills } from "../skills/built-in";
import { parseDashboardCommand } from "../dashboards/requests";
import { parseCommand } from "../tools/radium";
import { discoverSkills, loadSkill, offeredSystemSkills, parseSkillDocument } from "./skills";

test("parses folded metadata and preserves body text without interpreting allowed-tools", () => {
  const source =
    "---\r\nname: example\r\ndescription: >-\r\n  Read\r\n  this\r\nallowed-tools: Bash\r\nmetadata:\r\n  author: me\r\n---\r\n# Body\r\n";
  expect(parseSkillDocument("example", source)).toEqual({
    name: "example",
    description: "Read this",
    "allowed-tools": "Bash",
    metadata: { author: "me" },
    body: "# Body\r\n",
  });
  expect(parseSkillDocument("other", source)).toBeNull();
});

test("the bundled playground loads without a Worker and its examples are executable connector requests", async () => {
  const catalog = await discoverSkills({
    assets: systemSkills,
    workerId: null,
    states: [],
    enabled: true,
  });
  const loaded = await loadSkill(
    { name: "radium-playground" },
    { catalog, assets: systemSkills, authorized: async () => true },
  );
  if (!loaded.ok || !loaded.body) throw new Error("missing playground");
  const commands = loaded.body
    .split("\n")
    .filter((line) => line.startsWith("    radium "))
    .map((line) => parseCommand(line.trim()));
  expect(commands.map((command) => (command === "list" ? command : command.operation))).toEqual([
    "decisions",
    "extractions",
    "embeddings",
  ]);
});

test("the dashboards skill is offered only while its tool set is on, and its commands parse", async () => {
  expect(Object.keys(offeredSystemSkills(systemSkills, ["radium", "skills"]))).toEqual([
    "radium-playground",
  ]);
  const assets = offeredSystemSkills(systemSkills, ["skills", "dashboards"]);
  const catalog = await discoverSkills({ assets, workerId: null, states: [], enabled: true });
  const loaded = await loadSkill(
    { name: "radium-dashboards" },
    { catalog, assets, authorized: async () => true },
  );
  if (!loaded.ok || !loaded.body) throw new Error("missing dashboards skill");
  const operations = loaded.body
    .split("\n")
    .filter((line) => line.startsWith("    radium "))
    .map((line) => parseDashboardCommand(line.trim())?.operation);
  expect(operations).toEqual(["guide", "list", "create", "get", "edit"]);
  // The component reference comes from `guide` only.
  expect(loaded.body).not.toContain("## Component Signatures");

  const disabled = await discoverSkills({
    assets,
    workerId: null,
    states: [{ name: "radium-dashboards", scope: "system", enabled: false, workerId: null }],
    enabled: true,
  });
  expect(disabled.skills.map((skill) => skill.name)).toEqual(["radium-playground"]);
});

test("loading addresses only the catalog winner, rechecks access and fails closed for stale resources", async () => {
  const assets = { demo: "---\nname: demo\ndescription: system\n---\nsystem fallback" };
  const entry = {
    name: "demo",
    description: "project",
    scope: "project" as const,
    sourceId: ".agents" as const,
    resources: ["references/guide"],
  };
  const source: SkillSourcePort = {
    async read(op) {
      if (op.tool !== "read_skill_resource" || op.scope !== "project") throw new Error();
      return {
        ok: true,
        tool: op.tool,
        skillDirectory: "/repo/.agents/skills/demo",
        content: op.resource
          ? "guide"
          : "---\nname: demo\ndescription: project\nallowed-tools: Read\n---\nproject only",
      };
    },
  };
  const context = { source, assets, catalog: { skills: [entry] }, authorized: async () => true };
  expect(await loadSkill({ name: "demo" }, context)).toMatchObject({
    ok: true,
    body: "project only",
    allowedTools: "Read",
    resources: entry.resources,
  });
  expect(await loadSkill({ name: "demo", resource: "references/guide" }, context)).toMatchObject({
    ok: true,
    content: "guide",
  });
  const denied = { ok: false, code: "SKILL_UNAVAILABLE" } as const;
  expect(await loadSkill({ name: "demo" }, { ...context, authorized: async () => false })).toEqual(
    denied,
  );
  expect(await loadSkill({ name: "demo" }, { ...context, source: undefined })).toEqual(denied);
  expect(await loadSkill({ name: "unknown" }, context)).toEqual(denied);
  expect(await loadSkill({ name: "demo", resource: "../secret" }, context)).toEqual(denied);
  expect(await loadSkill({ name: "demo", resource: "references/unknown" }, context)).toEqual(
    denied,
  );
});

test("orientation stays stable and disabled orientation still delivers guidance and catalog", () => {
  const catalog = {
    userInstructions: "USER",
    projectInstructions: "PROJECT",
    skills: [
      {
        scope: "system" as const,
        name: "demo",
        description: "Summary",
        resources: ["assets/hidden"],
      },
    ],
  };
  const fallback = skillInstructions(catalog);
  expect(fallback).toStartWith("# AGENTS.md\nUSER\n\nPROJECT\n\n# Skills");
  expect(fallback).not.toContain("assets/hidden");
  const full = chatSystemPrompt({ catalog, codeMode: "CODE", model: { slug: "model" } });
  expect(full).toStartWith(`${chatSystemPrompt({})}\n\n${fallback}\n\nCODE\n\n# Model`);
  expect(skillInstructions({ skills: [] })).toBe("");
  const capped = skillInstructions({
    ...catalog,
    skills: [],
    userInstructions: "é".repeat(16382),
    projectInstructions: "abc",
  });
  expect(capped).toBe("# AGENTS.md\n" + "é".repeat(16382) + "\n\nab");
});

test("project overrides user and system without exposing a disabled fallback", async () => {
  const assets = { demo: "---\nname: demo\ndescription: System\n---\nsecret" };
  const source: SkillSourcePort = {
    async read({ scope }) {
      return {
        ok: true,
        tool: "discover_skills",
        skills: [{ name: "demo", description: scope, sourceId: ".agents", scope, resources: [] }],
        instructions: scope,
      };
    },
  };
  const input = { assets, workerId: "worker", enabled: true, states: [] };
  expect((await discoverSkills(input)).skills).toMatchObject([{ scope: "system" }]);
  expect((await discoverSkills({ ...input, source })).skills).toMatchObject([{ scope: "project" }]);
  const disabled = await discoverSkills({
    ...input,
    source,
    states: [{ workerId: null, name: "demo", scope: "project", enabled: false }],
  });
  expect(disabled).toEqual({
    skills: [],
    userInstructions: "user",
    projectInstructions: "project",
  });
  const offline = await discoverSkills({
    ...input,
    source: {
      read: async () => {
        throw new Error("offline");
      },
    },
  });
  expect(offline.skills).toMatchObject([{ scope: "system" }]);
  expect(JSON.stringify(offline)).not.toContain("secret");
});

test("skips invalid names, aliases, duplicate keys, empty and oversized descriptions", () => {
  for (const name of ["A", "bad--name", "a".repeat(65), "-bad", "bad-"]) {
    expect(parseSkillDocument(name, `---\nname: ${name}\ndescription: ok\n---`)).toBeNull();
  }
  for (const value of [
    "''",
    "foo\nname: demo",
    "a".repeat(1025),
    "&a hello\nlicense: *a",
    "[bad",
  ]) {
    expect(parseSkillDocument("demo", `---\nname: demo\ndescription: ${value}\n---`)).toBeNull();
  }
});
