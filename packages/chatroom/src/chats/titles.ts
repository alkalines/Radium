import {
  experimental_extract,
  generateText,
  type Experimental_ExtractionModel,
  type LanguageModel,
} from "ai";
import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";

import type { WorkspaceSettings } from "contracts/workspaces/settings";

import { models } from "gateway/db/schema/gateway";
import { routableModelSlugs } from "gateway/routable";
import type { Database } from "platform/ports/types";

/*
 * Chat titles. Chats are end-to-end encrypted, so a title can only be generated where the first
 * prompt exists in plaintext: in memory during the chat's first turn, or from a prompt the client
 * sends with `chats.regenerateTitle`. It is never queued (an outbox job would have to store the
 * prompt) and the result is sealed to the chat's key before it is stored.
 */

// Provider-facing constraints stay in descriptions: OpenAI strict JSON Schema rejects
// `format: "emoji"`; `sanitizeTitle` enforces length and fallbacks after generation.
const titleSchema = z.object({
  emoji: z.string().describe("Exactly one emoji that represents the user's first message."),
  title: z
    .string()
    .describe("A concise chat title, no emoji, 2 to 5 words, at most 32 characters."),
});

export type ChatTitle = z.infer<typeof titleSchema>;

/** Longest first prompt sent to the title model. */
export const MAX_TITLE_PROMPT_CHARS = 8000;

const TITLE_SYSTEM_PROMPT = [
  "Generate a compact chat title from the user's initial message only.",
  "Return JSON only with keys emoji and title.",
  "The emoji value must contain exactly one emoji. The title value must contain one short title.",
  "The title must be 2 to 5 words, at most 32 characters, and fit in a narrow sidebar.",
  "Do not mention assistant responses, because none exist yet.",
].join(" ");

/** Normalizes a generated pair and supplies stable defaults when either part is empty. */
export function sanitizeTitle(title: ChatTitle): ChatTitle {
  const normalized = title.title.replace(/\s+/g, " ").trim().slice(0, 32);
  return {
    emoji: Array.from(title.emoji.trim())[0] ?? "💬",
    title: normalized || "New chat",
  };
}

/**
 * Reads a model's title answer: JSON (bare or in a code fence) with `emoji` and `title`, else
 * plain text with an optional leading emoji.
 */
export function titleFromText(text: string): ChatTitle {
  const trimmed = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  try {
    const parsed = titleSchema.safeParse(JSON.parse(trimmed));
    if (parsed.success) return sanitizeTitle(parsed.data);
  } catch {
    // Not JSON: plain text.
  }
  const [first = "", ...rest] = Array.from(trimmed);
  if (/\p{Extended_Pictographic}/u.test(first)) {
    return sanitizeTitle({ emoji: first, title: rest.join("").replace(/^[\s:.-]+/, "") });
  }
  return sanitizeTitle({ emoji: "💬", title: trimmed });
}

/**
 * Generates a title from the first prompt. The model is asked for JSON in the prompt rather than
 * through a response format, which not every routed provider supports; unparsable text still
 * yields a best-effort title. Failures propagate (their messages can echo the prompt, so callers
 * must not forward them).
 */
export async function generateChatTitle(model: LanguageModel, prompt: string): Promise<ChatTitle> {
  const result = await generateText({
    model,
    instructions: TITLE_SYSTEM_PROMPT,
    prompt: prompt.slice(0, MAX_TITLE_PROMPT_CHARS),
    temperature: 0.2,
    maxOutputTokens: 80,
  });
  return titleFromText(result.text);
}

/**
 * Generates a title by extracting typed `title`/`emoji` text fields from the first prompt.
 * A null value falls back to the answer's guess; when neither is present (or the model refuses
 * or fails) the call throws and callers fall through to the LLM title path. Provider errors
 * propagate to the caller, which must not forward their messages (they can echo the prompt).
 */
export async function generateChatTitleByExtraction(
  model: Experimental_ExtractionModel,
  prompt: string,
): Promise<ChatTitle> {
  const { answers } = await experimental_extract({
    model,
    state: prompt.slice(0, MAX_TITLE_PROMPT_CHARS),
    fields: {
      title: {
        type: "text",
        instructions:
          "A concise chat title composed from the message: no emoji, 2 to 5 words, at most 32 characters.",
      },
      emoji: {
        type: "text",
        instructions: "Exactly one emoji that represents the message.",
      },
    },
  });
  const title = answers.title?.value ?? answers.title?.guess ?? "";
  if (!title.trim()) throw new Error("Extraction returned no title.");
  return sanitizeTitle({
    emoji: answers.emoji?.value ?? answers.emoji?.guess ?? "",
    title,
  });
}

/**
 * The chat-attributed capture context for title generation: the same telemetry settings the
 * turn runs under (workspace flags narrowed by the Chatroom recording switch, attributed to the
 * acting user), or `undefined` when workspace capture is disabled.
 */
export function chatCaptureContext(
  workspace: { settings: WorkspaceSettings },
  userId: string,
): { settings: WorkspaceSettings["telemetry"]; userId: string } | undefined {
  const { telemetry } = workspace.settings;
  if (!telemetry.enabled) return undefined;
  return {
    settings: telemetry.recordChatroomContent
      ? telemetry
      : { ...telemetry, recordInputs: false, recordOutputs: false },
    userId,
  };
}

/**
 * The decisions model titles extract with: the workspace's configured title decisions model,
 * when routable now; `null` otherwise (titles then use the LLM path exactly as before).
 */
export async function titleDecisionsModelFor(
  db: Database,
  workspace: { id: string; settings: { titleDecisionsModel: string | null } },
): Promise<string | null> {
  const slug = workspace.settings.titleDecisionsModel;
  if (!slug) return null;
  const [model] = await db
    .select({ slug: models.slug })
    .from(models)
    .where(and(eq(models.slug, slug), eq(models.type, "decisions")));
  if (!model) return null;
  return (await routableModelSlugs(db, workspace.id, [slug])).has(slug) ? slug : null;
}

/** Text of the first user message of a UI message history, for the title prompt. */
export function firstUserMessageText(
  messages: ReadonlyArray<{ role: string; parts: readonly unknown[] }>,
): string {
  const first = messages.find((message) => message.role === "user");
  if (!first) return "";
  return first.parts
    .flatMap((part) =>
      part && typeof part === "object" && "type" in part && part.type === "text" && "text" in part
        ? [String(part.text).trim()]
        : [],
    )
    .filter(Boolean)
    .join(" ")
    .trim();
}

/** Catalogue models that read and write text: the ones able to answer a text prompt. */
const textToText = and(
  eq(models.type, "chat"),
  sql`${models.architecture}->'input_modalities' ? 'text'`,
  sql`${models.architecture}->'output_modalities' ? 'text'`,
);

/** `slug` when it is a text-to-text model the workspace can route now, else `null`. */
export async function routableTextModel(
  db: Database,
  workspaceId: string,
  slug: string | null,
): Promise<string | null> {
  if (!slug) return null;
  const [model] = await db
    .select({ slug: models.slug })
    .from(models)
    .where(and(eq(models.slug, slug), textToText));
  if (!model) return null;
  return (await routableModelSlugs(db, workspaceId, [slug])).has(slug) ? slug : null;
}

/**
 * The model titles use: the workspace's title model, else its default model, when routable and
 * text-to-text; else the first such routable model by slug; `null` when there is none.
 */
export async function titleModelFor(
  db: Database,
  workspace: { id: string; settings: { titleModel: string | null; defaultModel: string | null } },
): Promise<string | null> {
  const { titleModel, defaultModel } = workspace.settings;
  const preferred = await routableTextModel(db, workspace.id, titleModel ?? defaultModel);
  if (preferred) return preferred;
  const candidates = await db
    .select({ slug: models.slug })
    .from(models)
    .where(textToText)
    .orderBy(asc(models.slug))
    .limit(500);
  const routable = await routableModelSlugs(
    db,
    workspace.id,
    candidates.map((model) => model.slug),
  );
  return candidates.find((model) => routable.has(model.slug))?.slug ?? null;
}
