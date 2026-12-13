import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { toBuffer } from "platform/db/bytes";
import { chats } from "platform/db/schema/chats";
import { loadWorkspaceAccess } from "platform/workspaces/access";
import { canManageChat, chatProcedure, managedChatProcedure } from "./access";
import { announceChatChange, chatAudience } from "./audience";
import { readLease, requestStop } from "./generation";
import { currentChatPublicKey } from "./keys";
import { invalidSealedContent, sealChatTitle } from "./sealing";
import {
  chatCaptureContext,
  generateChatTitle,
  generateChatTitleByExtraction,
  MAX_TITLE_PROMPT_CHARS,
  titleDecisionsModelFor,
  titleModelFor,
  type ChatTitle,
} from "./titles";

export const generationProcedures = {
  /**
   * Stops the chat's running generation, whichever process runs it; that process saves the
   * partial reply as `interrupted`. Allowed for whoever started it and for chat managers. A chat
   * with nothing running is a no-op.
   */
  stop: chatProcedure.mutation(async ({ ctx }) => {
    const lease = await readLease(ctx.kv, ctx.chat.id);
    if (!lease) return;
    if (
      lease.userId !== ctx.identity.id &&
      !canManageChat(ctx.chat, ctx.workspace, ctx.identity.id)
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Only the sender or a chat manager can stop it.",
      });
    }
    await requestStop(ctx.bus, ctx.chat.id, lease.streamId);
  }),

  /**
   * Generates a new title from the first prompt the client sends (the server cannot read stored
   * messages) and stores it sealed to the chat's current key. Managers only.
   */
  regenerateTitle: managedChatProcedure
    .input(z.object({ prompt: z.string().trim().min(1).max(MAX_TITLE_PROMPT_CHARS) }))
    .mutation(async ({ ctx, input }) => {
      const key = await currentChatPublicKey(ctx.db, ctx.chat, ctx.workspace);
      const workspace = await loadWorkspaceAccess(ctx.db, {
        workspace: ctx.workspace.id,
        userId: ctx.identity.id,
      });
      if (!key || !workspace) invalidSealedContent();
      const decisionsSlug = await titleDecisionsModelFor(ctx.db, workspace);
      const slug = await titleModelFor(ctx.db, workspace);
      if (!slug && !decisionsSlug) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "No model can generate titles.",
        });
      }
      if (!ctx.completionModel && !decisionsSlug) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Completions are not wired.",
        });
      }
      const capture = chatCaptureContext(workspace, ctx.identity.id);
      let title: ChatTitle | undefined;
      if (decisionsSlug && ctx.decisionsExtraction) {
        try {
          title = await generateChatTitleByExtraction(
            ctx.decisionsExtraction(
              {
                workspaceId: workspace.id,
                chat: { chatId: ctx.chat.id, userId: ctx.identity.id },
                capture,
              },
              decisionsSlug,
            ),
            input.prompt,
          );
        } catch {
          // Extraction failed; the LLM title path below is the fallback.
        }
      }
      if (!title) {
        if (!ctx.completionModel || !slug) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "No model can generate titles.",
          });
        }
        try {
          title = await generateChatTitle(
            ctx.completionModel(
              {
                workspaceId: workspace.id,
                chat: { chatId: ctx.chat.id, userId: ctx.identity.id },
                capture,
              },
              slug,
              {},
            ),
            input.prompt,
          );
        } catch {
          // Provider errors can echo the prompt; report only that it failed.
          throw new TRPCError({ code: "BAD_GATEWAY", message: "Title generation failed." });
        }
      }
      const sealed = await sealChatTitle(
        { workspace: workspace.id, e2eeId: ctx.chat.e2eeId, ...key },
        title,
      );
      const updated = await ctx.db
        .update(chats)
        .set({ sealedTitle: toBuffer(sealed.box), sealedTitleEpoch: sealed.epoch })
        .where(
          and(eq(chats.id, ctx.chat.id), eq(chats.keyEpoch, sealed.epoch), eq(chats.rekey, false)),
        )
        .returning({ id: chats.id });
      if (updated.length === 0) invalidSealedContent();
      await announceChatChange(ctx.kv, await chatAudience(ctx.db, ctx.chat, ctx.workspace), {
        id: ctx.chat.id,
        workspaceId: ctx.workspace.id,
      });
    }),
};
