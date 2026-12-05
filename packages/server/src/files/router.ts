import { TRPCError } from "@trpc/server";
import {
  MAX_ENCRYPTED_FILE_BYTES,
  encryptedFileFieldsSchema,
  fileUploadSchema,
} from "contracts/files";
import { z } from "zod";

import { router } from "platform/trpc/init";
import { sessionProcedure } from "platform/trpc/procedures";
import { loadWorkspaceAccess } from "platform/workspaces/access";
import { saveFile } from "platform/files/store";

/**
 * tRPC's fetch adapter hands a `multipart/form-data` request to the procedure as a `FormData`, so
 * the input cannot be an object with a `workspace` field (and `workspaceProcedure`'s own input
 * cannot parse it). The values are form fields instead: `workspace` (id), `file` (the sealed
 * envelope) and the E2EE metadata of `encryptedFileFieldsSchema` (`fileId`, `e2eeParent`,
 * `capsule`, `chatEpoch`, `contentType`).
 *
 * The media type travels as its own field because the part's `Content-Type` header does not
 * survive parsing on every runtime: Bun 1.4's multipart parser ignores it and guesses from the
 * file name's extension, Node honors it. No file name is stored.
 */
const uploadInput = z
  .instanceof(FormData)
  .transform((form) => ({
    workspace: form.get("workspace"),
    file: form.get("file"),
    fileId: form.get("fileId"),
    e2eeParent: form.get("e2eeParent"),
    capsule: form.get("capsule"),
    chatEpoch: form.get("chatEpoch"),
    contentType: form.get("contentType"),
  }))
  .pipe(
    z.object({
      workspace: z.string().min(1),
      file: z.instanceof(File),
      ...encryptedFileFieldsSchema.shape,
    }),
  );

export const filesRouter = router({
  /**
   * Stores one sealed file for the caller in a workspace they can access. Clients send a
   * `FormData` through tRPC's non-batching `httpLink` (`httpBatchLink` only carries JSON). The
   * HTTP layer rejects bodies above the cap before buffering them (`limitUploadBody`); the size
   * is checked again here because the `FormData` limit is on the whole request. The cap covers
   * the envelope overhead (`MAX_ENCRYPTED_FILE_BYTES`).
   *
   * The upload is pending until a chat references it (`linkChatFiles`); unreferenced uploads
   * are deleted after 24 h by `files:sweep`.
   */
  upload: sessionProcedure
    .input(uploadInput)
    .output(fileUploadSchema)
    .mutation(async ({ ctx, input }) => {
      const access = await loadWorkspaceAccess(ctx.db, {
        workspace: input.workspace,
        userId: ctx.identity.id,
      });
      if (access === null)
        throw new TRPCError({ code: "NOT_FOUND", message: "Workspace not found" });

      if (input.file.size > MAX_ENCRYPTED_FILE_BYTES) {
        throw new TRPCError({
          code: "PAYLOAD_TOO_LARGE",
          message: `Files are limited to ${MAX_ENCRYPTED_FILE_BYTES} bytes`,
        });
      }

      return saveFile(ctx, {
        workspaceId: access.id,
        uploaderId: ctx.identity.id,
        fields: input,
        bytes: new Uint8Array(await input.file.arrayBuffer()),
      });
    }),
});
