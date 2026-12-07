import { MAX_ENCRYPTED_FILE_BYTES } from "contracts/files";
import { eq } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";

import { readSession } from "platform/auth/session";
import { files } from "platform/db/schema/files";
import type { Services } from "../http/services";
import { canReadFile } from "platform/files/policy";
import { readFileBytes } from "platform/files/store";

/** Room for the multipart framing and the form fields around a maximum-size file. */
const MAX_UPLOAD_REQUEST_BYTES = MAX_ENCRYPTED_FILE_BYTES + 64 * 1024;

/**
 * Bounds `multipart/form-data` requests before tRPC buffers them: the fetch adapter calls
 * `request.formData()`, which reads the whole body with no limit of its own. The server's HTTP
 * layer never delivers more bytes than `Content-Length` declares, so checking that header bounds
 * the buffer; a multipart request without it (chunked) is refused rather than read unbounded.
 * Mount it on the tRPC endpoint.
 *
 * Multipart is a CORS-safelisted content type, so a cross-site page can submit one without a
 * preflight and with the session cookie attached. An `Origin` whose host is not this request's
 * host (mirroring the WebSocket bridge's `isSameOrigin`) is refused; non-browser clients send no
 * `Origin` and keep working, as do same-origin browsers (their `Origin` host always matches).
 */
export const limitUploadBody: MiddlewareHandler = async (c, next) => {
  const contentType = c.req.header("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("multipart/form-data")) return next();

  const origin = c.req.header("origin");
  if (origin) {
    const host = c.req.header("x-forwarded-host") ?? c.req.header("host");
    let sameOrigin = false;
    try {
      sameOrigin = new URL(origin).host === host;
    } catch {
      sameOrigin = false;
    }
    if (!sameOrigin) return c.json({ error: "Cross-origin upload rejected" }, 403);
  }

  const declared = c.req.header("content-length");
  if (declared === undefined) return c.json({ error: "Content-Length required" }, 411);

  const length = Number(declared);
  if (!Number.isSafeInteger(length) || length < 0) {
    return c.json({ error: "Invalid Content-Length" }, 400);
  }
  if (length > MAX_UPLOAD_REQUEST_BYTES) return c.json({ error: "Upload too large" }, 413);

  return next();
};

/**
 * `GET /api/files/:id`: downloads a file for the signed-in caller if {@link canReadFile} allows.
 * Missing, unauthorized and signed-out requests are indistinguishable (404 for any signed-in
 * caller, 401 only when there is no session at all) so ids cannot be probed.
 */
export function filesRoutes(services: () => Promise<Services>) {
  const app = new Hono();

  app.get("/api/files/:id", async (c) => {
    const { auth, ports } = await services();

    const session = await readSession(auth, c.req.raw.headers);
    if (session === null) return c.json({ error: "Unauthorized" }, 401);

    const [file] = await ports.db
      .select()
      .from(files)
      .where(eq(files.id, c.req.param("id")));
    if (!file || !(await canReadFile(ports.db, file, session.identity.id))) {
      return c.json({ error: "Not found" }, 404);
    }

    // Files never change after upload, so the digest is a complete validator. It is checked after
    // authorization so a revoked reader cannot confirm content with a stale ETag.
    const etag = `"${file.sha256}"`;
    const headers = new Headers({
      ETag: etag,
      "Cache-Control": "private, no-cache",
      "X-Content-Type-Options": "nosniff",
    });
    if (c.req.header("if-none-match") === etag) return new Response(null, { status: 304, headers });

    const bytes = await readFileBytes(ports.blobs, file);
    if (bytes === null) {
      // Metadata without bytes is a storage fault, not something to tell the caller about.
      console.error(`[files] blob missing for file ${file.id}`);
      return c.json({ error: "Not found" }, 404);
    }

    // Attachments are sealed envelopes: whatever media type the uploader declared, the bytes are
    // opaque and never rendered by the browser (clients decrypt and render them themselves).
    headers.set("Content-Type", "application/octet-stream");
    headers.set("Content-Length", String(bytes.byteLength));
    headers.set("Content-Security-Policy", "default-src 'none'; sandbox");
    headers.set("Content-Disposition", "attachment");

    return new Response(bytes as Uint8Array<ArrayBuffer>, { status: 200, headers });
  });

  return app;
}
