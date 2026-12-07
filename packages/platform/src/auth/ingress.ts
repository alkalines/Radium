import type { ServerEnv } from "../env";
import { clientAddress, PROXY_CLIENT_IP_HEADER, PROXY_SECRET_HEADER } from "../http/client-address";

/**
 * Request header Better Auth reads the client address from (`advanced.ipAddress.ipAddressHeaders`:
 * rate-limit buckets and `session.ipAddress`). Only {@link prepareAuthRequest} sets it; any value
 * the request arrived with is removed first, so a client cannot pick its own rate-limit bucket
 * (audit I4).
 */
export const CLIENT_IP_HEADER = "x-radium-client-ip";

/**
 * Largest auth request body accepted. OPAQUE messages are capped at 4096 base64url characters
 * and a key bundle is about 3 KB; the headroom is for profile updates carrying a resized avatar
 * data URL. Anything larger is refused before Better Auth parses JSON (audit I5).
 */
export const MAX_AUTH_REQUEST_BYTES = 256 * 1024;

/**
 * Reads the body up to `limit` bytes. Returns `null` as soon as the declared or streamed size
 * exceeds it, so an oversized (or chunked, undeclared) body is never buffered whole.
 */
async function readBoundedBody(request: Request, limit: number) {
  const declared = request.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= limit)) {
    return null;
  }
  if (!request.body) {
    return new Uint8Array(0);
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;

    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }

  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/**
 * Ingress policy for every Better Auth HTTP request (`/api/auth/*`), applied before Better Auth
 * sees it (its rate limiter runs before any plugin hook could change headers):
 *
 * - Sets {@link CLIENT_IP_HEADER} to {@link clientAddress} and strips the proxy headers so the
 *   secret never reaches Better Auth or its logs. Without an address Better Auth falls back to one
 *   shared bucket per path and logs a warning: a denial-of-service risk, not a bypass. Behind the
 *   web app's proxy without `AUTH_PROXY_SECRET`, every user shares the web server's bucket.
 * - Bounds the body to {@link MAX_AUTH_REQUEST_BYTES}.
 * - Refuses OPAQUE POSTs whose `Origin` is not the web app (`SITE_URL`). Better Auth's own
 *   origin check skips the plugin's endpoints (assessment F7), so without this a third-party page
 *   could sign a visitor into an attacker's account (login CSRF).
 *
 * Server-side `auth.api` calls do not pass through here.
 *
 * @returns the request to hand to Better Auth, or a 403/413 response.
 */
export async function prepareAuthRequest(
  request: Request,
  env: ServerEnv,
): Promise<Request | Response> {
  // OPAQUE endpoints: `/sign-up/opaque/*`, `/sign-in/opaque/*`, `/opaque/*`, `/reset/opaque/*`.
  const isOpaqueEndpoint = new URL(request.url).pathname.split("/").includes("opaque");
  const origin = request.headers.get("origin");
  if (request.method === "POST" && isOpaqueEndpoint && origin !== new URL(env.SITE_URL).origin) {
    return Response.json({ message: "Invalid origin." }, { status: 403 });
  }

  const address = await clientAddress(request, env);
  const headers = new Headers(request.headers);
  headers.delete(PROXY_SECRET_HEADER);
  headers.delete(PROXY_CLIENT_IP_HEADER);
  headers.delete(CLIENT_IP_HEADER);
  if (address) headers.set(CLIENT_IP_HEADER, address);

  if (request.method === "GET" || request.method === "HEAD") {
    return new Request(request.url, { method: request.method, headers });
  }

  const body = await readBoundedBody(request, MAX_AUTH_REQUEST_BYTES);
  if (!body) {
    return Response.json({ message: "Request body too large." }, { status: 413 });
  }
  return new Request(request.url, { method: request.method, headers, body });
}
