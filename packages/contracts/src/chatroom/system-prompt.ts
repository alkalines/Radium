import { z } from "zod";

/**
 * Workspace switches for the Chatroom system prompt (`workspace_settings.systemPrompt`).
 * `modelIdentity` only applies while `enabled` is on; it is kept when the prompt is off so
 * switching the prompt back on restores the previous choice.
 */
export const systemPromptSettingsSchema = z.object({
  enabled: z.boolean(),
  modelIdentity: z.boolean(),
});

export type SystemPromptSettings = z.infer<typeof systemPromptSettingsSchema>;

/** Effective settings when a workspace has never changed them: everything on. */
export const DEFAULT_SYSTEM_PROMPT_SETTINGS: SystemPromptSettings = {
  enabled: true,
  modelIdentity: true,
};
