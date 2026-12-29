import { parse } from "yaml";
import { DASHBOARDS_TOOL_SET_ID } from "contracts/chatroom/tools";
import { skillDocumentSchema, type SkillCatalogEntry } from "contracts/worker/skills";
import { eq } from "drizzle-orm";
import { workspaceSkillStates } from "platform/db/schema/skills";
import type { Database } from "platform/ports/types";
import type { SkillSourcePort } from "../deps";
import { skillResourceSchema } from "contracts/worker/tasks";

/** The model gets catalog metadata at turn start. Bodies are resolved only on load. */
export type CatalogSkill =
  | SkillCatalogEntry
  | {
      name: string;
      description: string;
      scope: "system";
      resources: string[];
    };
export type SkillCatalog = {
  skills: CatalogSkill[];
  userInstructions?: string;
  projectInstructions?: string;
};

const unavailable = { ok: false, code: "SKILL_UNAVAILABLE" } as const;

/** Resolve only a catalog winner, never a model-supplied directory, backend or fallback. */
export async function loadSkill(
  input: { name: string; resource?: string },
  context: {
    catalog: SkillCatalog;
    assets: Readonly<Record<string, string>>;
    source?: SkillSourcePort;
    authorized: (skill: CatalogSkill) => Promise<boolean>;
  },
) {
  const { name, resource } = input;
  const skill = context.catalog.skills.find((entry) => entry.name === name);
  if (!skill) return unavailable;
  if (
    resource !== undefined &&
    (!skillResourceSchema.safeParse(resource).success || !skill.resources.includes(resource))
  )
    return unavailable;
  try {
    if (!(await context.authorized(skill))) return unavailable;
    let skillDirectory: string;
    let content: string;
    if (skill.scope === "system") {
      if (resource !== undefined || !Object.hasOwn(context.assets, name)) return unavailable;
      content = context.assets[name] ?? "";
      skillDirectory = `radium://skills/${name}`;
    } else {
      const result = await context.source?.read({
        tool: "read_skill_resource",
        scope: skill.scope,
        sourceId: skill.sourceId,
        name,
        resource,
      });
      if (!result?.ok || result.tool !== "read_skill_resource") return unavailable;
      if (resource !== undefined) return { ok: true, name, resource, content: result.content };
      content = result.content;
      skillDirectory = result.skillDirectory;
    }
    const document = parseSkillDocument(name, content);
    if (!document) return unavailable;
    return {
      ok: true,
      name,
      body: document.body,
      skillDirectory,
      resources: skill.resources,
      allowedTools: document["allowed-tools"],
    };
  } catch {
    return unavailable;
  }
}

const documentSchema = skillDocumentSchema((header) =>
  parse(header, { maxAliasCount: 0, logLevel: "error" }),
);

/** A mismatched name must never let a directory impersonate another skill. */
export function parseSkillDocument(directoryName: string, source: string) {
  const parsed = documentSchema.safeParse(source);
  if (!parsed.success || parsed.data.name !== directoryName) return null;
  return parsed.data;
}

export type SkillState = Pick<
  typeof workspaceSkillStates.$inferSelect,
  "workerId" | "enabled" | "scope" | "name"
>;

export async function skillStates(db: Database, workspaceId: string) {
  return db
    .select()
    .from(workspaceSkillStates)
    .where(eq(workspaceSkillStates.workspaceId, workspaceId));
}

export function skillDisabled(skill: CatalogSkill, states: SkillState[], workerId: string | null) {
  return states.some(
    (row) =>
      !row.enabled &&
      row.scope === skill.scope &&
      row.name === skill.name &&
      (row.workerId === null || row.workerId === workerId),
  );
}

/** Select winners before applying disables: a disabled override never reveals a different body. */
export function mergeSkills(
  sources: CatalogSkill[][],
  states: SkillState[],
  workerId: string | null,
) {
  const winners = new Map<string, CatalogSkill>();
  for (const skills of sources) {
    for (const skill of skills) if (!winners.has(skill.name)) winners.set(skill.name, skill);
  }
  return [...winners.values()]
    .filter((skill) => !skillDisabled(skill, states, workerId))
    .sort((a, b) => a.name.localeCompare(b.name, "en"));
}

export function systemCatalog(assets: Readonly<Record<string, string>>): CatalogSkill[] {
  const entries: CatalogSkill[] = [];
  for (const [name, source] of Object.entries(assets)) {
    const document = parseSkillDocument(name, source);
    if (document)
      entries.push({ name, scope: "system", description: document.description, resources: [] });
  }
  return entries;
}

/** Bundled skills about a tool set that is off by default; offered only while it is on. */
const SKILL_TOOL_SETS: Readonly<Record<string, string>> = {
  "radium-dashboards": DASHBOARDS_TOOL_SET_ID,
};

/** The bundled skills a chat with these enabled tool sets offers. */
export function offeredSystemSkills(
  assets: Readonly<Record<string, string>>,
  enabledToolSets: readonly string[],
): Readonly<Record<string, string>> {
  return Object.fromEntries(
    Object.entries(assets).filter(([name]) => {
      const toolSet = SKILL_TOOL_SETS[name];
      return toolSet === undefined || enabledToolSets.includes(toolSet);
    }),
  );
}

/** Each Worker scope can fail independently. A member never receives a Worker source. */
export async function discoverSkills(input: {
  source?: SkillSourcePort;
  assets: Readonly<Record<string, string>>;
  states: SkillState[];
  enabled: boolean;
  workerId: string | null;
}): Promise<SkillCatalog> {
  async function discover(scope: "project" | "user") {
    const result = await input.source
      ?.read({ tool: "discover_skills", scope })
      .catch(() => undefined);
    if (result?.ok && result.tool === "discover_skills") {
      return {
        skills: result.skills.filter((skill) => skill.scope === scope),
        instructions: result.instructions,
      };
    }
    return { skills: [] };
  }
  const [project, user] = await Promise.all([discover("project"), discover("user")]);
  return {
    skills: input.enabled
      ? mergeSkills(
          [project.skills, user.skills, systemCatalog(input.assets)],
          input.states,
          input.workerId,
        )
      : [],
    userInstructions: user.instructions,
    projectInstructions: project.instructions,
  };
}
