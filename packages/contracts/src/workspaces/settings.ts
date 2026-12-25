import { z } from "zod";

import { responseFormatSchema } from "../chatroom/response-format";
import { systemPromptSettingsSchema } from "../chatroom/system-prompt";
import { limitSettingsSchema } from "../limits/settings";
import { routingSettingsSchema } from "../routing/settings";
import { telemetrySettingsSchema } from "../telemetry/settings";
import { chatWorkerToolSchema } from "../worker/chat-tools";

/**
 * Effective workspace defaults: the stored `workspace_settings` row with every absent value
 * resolved to its documented default, so readers never branch on "unset". Members can read them;
 * only the owner changes them.
 */
export const workspaceSettingsSchema = z.object({
  /** Model slug preselected for new chats; `null` means none chosen. */
  defaultModel: z.string().nullable(),
  /** Model slug used for chat title generation; `null` means none chosen. */
  titleModel: z.string().nullable(),
  /** Decisions model slug used to extract chat titles; `null` means the LLM title path. */
  titleDecisionsModel: z.string().nullable(),
  /** Model slug that repairs Rich UI a reply got wrong; `null` means none chosen. */
  openUiRepairModel: z.string().nullable(),
  /** Show reasoning output in Chatroom. Defaults to on. */
  enableChainOfThought: z.boolean(),
  /** Gateway capture. Owner-only configuration: procedures must not return it to members. */
  telemetry: telemetrySettingsSchema,
  /**
   * Opt-in built-in tool set ids for ordinary sets. Unknown ids are kept in storage and dropped
   * when resolving a selection, so removing a tool set never invalidates rows.
   */
  builtinToolSets: z.array(z.string()),
  /** Default-on built-in tool sets switched off. */
  disabledBuiltinToolSets: z.array(z.string()),
  /** MCP server ids enabled by default for new chats. */
  mcpServers: z.array(z.string()),
  /** Worker tools preselected when a Worker is picked for a new chat. */
  workerTools: z.array(chatWorkerToolSchema),
  /** Gateway routing strategy, session affinity, retry and cooldown. */
  routing: routingSettingsSchema,
  /** Usage-limit alert thresholds. */
  limits: limitSettingsSchema,
  /** Chatroom system prompt switches. */
  systemPrompt: systemPromptSettingsSchema,
  /** How new chats format replies unless a chat chooses its own (Rich UI on by default). */
  responseFormat: responseFormatSchema,
  /**
   * Rich UI may render sandboxed HTML/JavaScript views (games, animations); scripts may load from
   * public CDNs. Off by default.
   */
  openUiHtmlView: z.boolean(),
});

export type WorkspaceSettings = z.infer<typeof workspaceSettingsSchema>;

/**
 * The defaults every member reads for new chats (`workspaces.settings`). Routing, limits and
 * telemetry are owner configuration and are read through their own domains' owner procedures.
 */
export const workspaceDefaultsSchema = workspaceSettingsSchema.pick({
  defaultModel: true,
  titleModel: true,
  titleDecisionsModel: true,
  openUiRepairModel: true,
  enableChainOfThought: true,
  builtinToolSets: true,
  disabledBuiltinToolSets: true,
  mcpServers: true,
  workerTools: true,
  systemPrompt: true,
  responseFormat: true,
  openUiHtmlView: true,
});

export type WorkspaceDefaults = z.infer<typeof workspaceDefaultsSchema>;

/**
 * What `workspaces.updateSettings` (owner) changes; omitted fields are kept. Settings validated
 * against another domain's tables (models, MCP servers, routing, limits, telemetry) have their
 * own writers in that domain.
 */
export const workspaceSettingsUpdateSchema = z
  .object({
    enableChainOfThought: z.boolean(),
    systemPrompt: systemPromptSettingsSchema,
    responseFormat: responseFormatSchema,
    openUiHtmlView: z.boolean(),
    workerTools: z
      .array(chatWorkerToolSchema)
      .refine((tools) => new Set(tools).size === tools.length, "Worker tools must be unique."),
  })
  .partial();

export type WorkspaceSettingsUpdate = z.infer<typeof workspaceSettingsUpdateSchema>;
