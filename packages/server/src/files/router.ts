import { TRPCError } from "@trpc/server";
import { MAX_FILE_BYTES, fileUploadSchema } from "contracts/files";
import { z } from "zod";

import { router } from "../trpc/init";
import { sessionProcedure } from "../trpc/procedures";
import { loadWorkspaceAccess } from "../workspaces/access";
import { saveFile } from "./store";

/**
 * tRPC's fetch adapter hands a `multipart/form-data` request to the procedure as a `FormData`, so
 * the input cannot be an object with a `workspace` field (and `workspaceProcedure`'s own input
 * cannot parse it). The values are form fields instead: `workspace` (id), `file` and an optional
 * `contentType`.
 *
 * The media type travels as its own field because the part's `Content-Type` header does not
 * survive parsing on every runtime: Bun 1.4's multipart parser ignores it and guesses from the
 * file name's extension (`upload.bin` → `application/octet-stream`), Node honors it. `file.type`
 * is only the fallback for clients that do not send the field.
 */
const uploadInput = z
  .instanceof(FormData)
  .transform((form) => ({
    workspace: form.get("workspace"),
    file: form.get("file"),
    contentType: form.get("contentType"),
  }))
  .pipe(
    z.object({
      workspace: z.string().min(1),
      file: z.instanceof(File),
      contentType: z.string().max(255).nullable(),
    }),
  );

export const filesRouter = router({
  /**
   * Stores one file for the caller in a workspace they can access. Clients send a `FormData` with
   * `workspace`, `file` and `contentType` (the file's media type) through tRPC's non-batching
   * `httpLink` (`httpBatchLink` only carries JSON). The HTTP layer rejects bodies above the cap
   * before buffering them (`limitUploadBody`);
   * the size is checked again here because the `FormData` limit is on the whole request.
   *
   * Any content type is accepted: attachments are arbitrary documents. Safety lives on download
   * (`nosniff`, forced `attachment` outside the image allow-list).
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

      if (input.file.size > MAX_FILE_BYTES) {
        throw new TRPCError({
          code: "PAYLOAD_TOO_LARGE",
          message: `Files are limited to ${MAX_FILE_BYTES} bytes`,
        });
      }

      return saveFile(ctx, {
        workspaceId: access.id,
        uploaderId: ctx.identity.id,
        contentType: input.contentType ?? input.file.type,
        bytes: new Uint8Array(await input.file.arrayBuffer()),
      });
    }),
});
