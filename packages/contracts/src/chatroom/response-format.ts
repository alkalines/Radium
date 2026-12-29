import { z } from "zod";

/**
 * How assistant replies in a chat may be formatted, a chat setting rather than a tool:
 * - `markdown`: Markdown-only replies.
 * - `openui`: replies may interleave Markdown with fenced `openui-lang` programs, which the web
 *   client renders as interactive UI (Rich UI). The model may still answer in plain Markdown.
 *
 * Persisted on chats and workspace defaults: never rename or reuse a value once shipped.
 */
export const RESPONSE_FORMATS = ["markdown", "openui"] as const;
export const responseFormatSchema = z.enum(RESPONSE_FORMATS);
export type ResponseFormat = z.infer<typeof responseFormatSchema>;

/** The format of a chat whose workspace has not chosen one: Rich UI on. */
export const DEFAULT_RESPONSE_FORMAT: ResponseFormat = "openui";
