import type { SystemPromptSettings } from "contracts/chatroom/system-prompt";
import { WORKER_INSTRUCTION_BYTES } from "contracts/worker/tasks";
import type { SkillCatalog } from "./skills";
import { eq } from "drizzle-orm";

import { authors, models } from "gateway/db/schema/gateway";
import type { Database } from "platform/ports/types";

/**
 * Radium orientation shared by every Chatroom request: the environment and the harness rules every
 * model needs, no style or conduct (those belong in opt-in rule packs). Invariant, so providers
 * can cache it as a prompt prefix.
 */
const RADIUM_ORIENTATION = `You are running inside Radium, a self-hosted workspace where people talk with AI models.

# Radium
- Chatroom: this conversation. The user picks the model and the tools available to it. Replies render as Markdown, including KaTeX math between \`$$\` delimiters, CJK text, and Mermaid diagrams in \`mermaid\` code fences.
- Gateway: routes your requests to the providers and accounts configured for the workspace.
- Worker: a machine the user may connect. Tools named \`worker_*\` read, edit, and create files and run commands on it; changes can require the user's approval.

# Rules
- Paths outside the selected Worker directory are out of scope. Radium asks the user for permission before a tool reaches them; you do not need to ask yourself, and a denial means the user declined.
- Files or changes you did not make may be the user's work. Investigate before deleting or overwriting them.
- Read and change files with the \`worker_*\` file tools; use \`worker_bash\` for everything else, including command-line tools.
- Run independent tool calls in parallel.`;

/** Catalogue identity of the answering model; name and author are absent without a catalogue row. */
export type ChatModelIdentity = { slug: string; name?: string; author?: string };

/** Independent of orientation settings. Reserve the user's bytes before truncating project guidance. */
export function skillInstructions(catalog?: SkillCatalog) {
  if (!catalog) return "";
  const sections: string[] = [];
  const text = [catalog.userInstructions, catalog.projectInstructions]
    .filter((value) => value?.trim())
    .join("\n\n");
  if (text) {
    const buffer = new Uint8Array(WORKER_INSTRUCTION_BYTES);
    const { written } = new TextEncoder().encodeInto(text, buffer);
    sections.push(`# AGENTS.md\n${new TextDecoder().decode(buffer.subarray(0, written))}`);
  }
  if (catalog.skills.length) {
    const rows = catalog.skills.map(({ name, description, scope }) =>
      JSON.stringify({ name, description, scope }),
    );
    sections.push(
      [
        "# Skills",
        "Use load_skill by name for relevant instructions or a listed resource.",
        ...rows,
      ].join("\n"),
    );
  }
  return sections.join("\n\n");
}

/**
 * Keep the invariant orientation first. Rich UI guidance follows it because it only changes with
 * the build and the workspace HTML view switch, so providers can cache both as one prefix before
 * the per-turn sections.
 */
export function chatSystemPrompt(options: {
  model?: ChatModelIdentity;
  codeMode?: string;
  openUi?: string;
  catalog?: SkillCatalog;
}) {
  const sections = [RADIUM_ORIENTATION];
  if (options.openUi) sections.push(options.openUi);
  const guidance = skillInstructions(options.catalog);
  if (guidance) sections.push(guidance);
  if (options.codeMode) sections.push(options.codeMode);
  const model = options.model;
  if (model) {
    // The slug comes from the request; JSON strings keep newlines and `#` inside each value.
    sections.push(
      [
        "# Model",
        `- Name: ${JSON.stringify(model.name ?? model.slug)}`,
        ...(model.author ? [`- Author: ${JSON.stringify(model.author)}`] : []),
        `- Slug: ${JSON.stringify(model.slug)}`,
      ].join("\n"),
    );
  }
  return sections.join("\n\n");
}

/**
 * What the workspace's system prompt settings ask for one request: `null` when the prompt is off,
 * otherwise the model identity to include (absent when the workspace hides it).
 */
export async function resolveSystemPrompt(
  db: Database,
  settings: SystemPromptSettings,
  slug: string,
): Promise<{ model?: ChatModelIdentity } | null> {
  if (!settings.enabled) return null;
  if (!settings.modelIdentity) return {};
  const [row] = await db
    .select({ name: models.name, author: authors.name })
    .from(models)
    .leftJoin(authors, eq(authors.id, models.authorId))
    .where(eq(models.slug, slug));
  return {
    model: {
      slug,
      ...(row ? { name: row.name } : {}),
      ...(row?.author ? { author: row.author } : {}),
    },
  };
}
