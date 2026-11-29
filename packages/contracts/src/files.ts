import { z } from "zod";

/** Largest accepted file. The web Composer checks the same limit before uploading. */
export const MAX_FILE_BYTES = 20 * 1024 * 1024;

/** What `files.upload` returns; `id` is also the path segment of `GET /api/files/:id`. */
export const fileUploadSchema = z.object({
  id: z.string(),
  size: z.number().int().nonnegative(),
  /** Lowercase `type/subtype` as stored; `application/octet-stream` when the client declared none. */
  contentType: z.string(),
  /** Lowercase hex SHA-256 of the bytes, computed by the server. */
  sha256: z.string(),
});

export type FileUpload = z.infer<typeof fileUploadSchema>;

/** URL a signed-in member opens to download a file. Same origin as the app, so cookies apply. */
export function fileUrl(id: string): string {
  return `/api/files/${encodeURIComponent(id)}`;
}
