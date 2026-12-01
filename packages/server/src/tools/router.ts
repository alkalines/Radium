import { TRPCError } from "@trpc/server";
import {
  chatToolsSchema,
  codeModeInteractionResponseSchema,
  storedBuiltinToolSets,
  toolSelectionSchema,
} from "contracts/chatroom/tools";
import { z } from "zod";

import { chatAudience } from "../chats/audience";
import { authorizeChat, managedChatProcedure, chatProcedure } from "../chats/access";
import { invalidate } from "../live/invalidations";
import { sessionProcedure } from "../trpc/procedures";
import { router } from "../trpc/init";
import { workspaceAudience } from "../workspaces/access";
import { ownedWorkspaceProcedure, workspaceProcedure } from "../workspaces/procedures";
import { settingsKey, writeWorkspaceSettings } from "../workspaces/settings";
import { interactionChat, recordInteractionAnswer } from "./interactions";
import { chatToolsKey, defaultsKey } from "./keys";
import { mcpServerProcedures } from "./mcp-servers";
import {
  loadDefaultSelection,
  loadEffectiveSelection,
  replaceDefaultMcpServers,
  sanitizeSelection,
  writeChatOverride,
} from "./selection";

/**
 * Chatroom tools: workspace MCP servers and Exa key (owner), the tool defaults every member reads,
 * per-chat overrides (chat managers) and Code Mode prompt answers. Credentials are write-only.
 */
export const toolsRouter = router({
  ...mcpServerProcedures,

  /** The workspace's default selection for new chats: enabled built-in sets and MCP servers. */
  defaults: workspaceProcedure.output(toolSelectionSchema).query(({ ctx }) => {
    return loadDefaultSelection(ctx.db, ctx.workspace.id);
  }),

  /**
   * Replaces the default selection with the sanitized input (unknown built-in sets and servers of
   * other workspaces are dropped) and returns what was stored. Owner only.
   */
  setDefaults: ownedWorkspaceProcedure
    .input(toolSelectionSchema)
    .output(toolSelectionSchema)
    .mutation(async ({ ctx, input }) => {
      const { workspace, ...requested } = input;

      const stored = await ctx.db.transaction(async (tx) => {
        // Writing the settings first locks the row, serializing concurrent default writers.
        await writeWorkspaceSettings(
          tx,
          workspace,
          storedBuiltinToolSets(requested.builtinToolSets),
        );
        const selection = await sanitizeSelection(tx, workspace, requested);
        await replaceDefaultMcpServers(tx, workspace, selection.mcpServers);
        return selection;
      });

      await invalidate(ctx.kv, await workspaceAudience(ctx.db, ctx.workspace), [
        defaultsKey(workspace),
        settingsKey(workspace),
      ]);
      return stored;
    }),

  /** The chat's effective selection: its override, else the workspace defaults. */
  chatTools: chatProcedure.output(chatToolsSchema).query(async ({ ctx }) => {
    const { selection, source } = await loadEffectiveSelection(
      ctx.db,
      ctx.chat,
      ctx.workspace.id,
    );
    return { ...selection, source };
  }),

  /**
   * Sets the chat's override from the sanitized selection, or clears it with `null` so the chat
   * inherits the defaults again. Chat managers only.
   */
  setChatTools: managedChatProcedure
    .input(z.object({ selection: toolSelectionSchema.nullable() }))
    .mutation(async ({ ctx, input }) => {
      await ctx.db.transaction(async (tx) => {
        await writeChatOverride(tx, ctx.chat, input.selection);
      });

      await invalidate(
        ctx.kv,
        await chatAudience(ctx.db, ctx.chat, ctx.workspace),
        [chatToolsKey(ctx.chat.id)],
      );
    }),

  /**
   * Answers a Code Mode prompt. Only the user whose request opened it can answer, while they still
   * see the chat, once, and with the kind of answer the prompt asked for. Missing, foreign and
   * expired prompts read the same.
   */
  answerInteraction: sessionProcedure
    .input(
      z.object({
        interaction: z.string().min(1).max(64),
        response: codeModeInteractionResponseSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const gone = new TRPCError({
        code: "NOT_FOUND",
        message: "This request is no longer waiting for an answer.",
      });
      const chatId = await interactionChat(ctx.kv, input.interaction, ctx.identity.id);
      if (chatId === null) throw gone;
      if (!(await authorizeChat(ctx.db, chatId, ctx.identity.id))) throw gone;

      const outcome = await recordInteractionAnswer(
        ctx.kv,
        input.interaction,
        ctx.identity.id,
        input.response,
      );
      if (outcome === "gone") throw gone;
      if (outcome === "answered") {
        throw new TRPCError({ code: "CONFLICT", message: "This request was already answered." });
      }
      if (outcome === "mismatch") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Answer does not match the request." });
      }
    }),
});
