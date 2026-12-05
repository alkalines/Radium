import { z } from "zod";

/**
 * Who sees a chat: `personal` (its creator only, even the workspace owner cannot), `shared` (the
 * creator plus picked members), `workspace` (everyone in the workspace).
 */
export const CHAT_SCOPES = ["personal", "shared", "workspace"] as const;
export const chatScopeSchema = z.enum(CHAT_SCOPES);
export type ChatScope = z.infer<typeof chatScopeSchema>;

/**
 * How a chat's latest request stopped before its reply finished, kept so the Session can offer to
 * continue after a reload. `interrupted`: stopped by the user or the server went away mid-run.
 * `failed`: an error ended it. `step_limit`: the model was still calling tools at the step cap.
 * Never carries error text: provider errors can echo prompts.
 */
export const CHAT_INTERRUPTION_KINDS = ["interrupted", "failed", "step_limit"] as const;
export const chatInterruptionSchema = z.enum(CHAT_INTERRUPTION_KINDS);
export type ChatInterruption = z.infer<typeof chatInterruptionSchema>;

/** Picked members a shared chat may have besides its creator. */
export const MAX_CHAT_MEMBERS = 200;
