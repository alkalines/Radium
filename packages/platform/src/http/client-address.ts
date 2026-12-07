import { equalBytes } from "radium-crypto";

import type { ServerEnv } from "../env";

/**
 * Headers a trusted proxy in front of the server (the web app's `/api` forwarder, Caddy) uses to
 * pass on the address of its own client. Honored only together with `AUTH_PROXY_SECRET`: without
 * the secret anyone could pick the address their rate limits are counted under (audit I4).
 */
export const PROXY_SECRET_HEADER = "x-radium-proxy-secret";
export const PROXY_CLIENT_IP_HEADER = "x-radium-proxy-client-ip";

/** SHA-256 of a header value, so secrets of any length compare in constant time. */
async function digest(text: string) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

/**
 * The client address to attribute this request to (rate limits, session records):
 *
 * - the one named by {@link PROXY_CLIENT_IP_HEADER} when the request carries `AUTH_PROXY_SECRET`
 *   in {@link PROXY_SECRET_HEADER};
 * - otherwise the socket peer. Nitro serves through srvx, which exposes it as `request.ip` on Bun
 *   (`server.requestIP()`) and Node (`socket.remoteAddress`; Nitro sets no `trustProxy`, so srvx
 *   never reads `X-Forwarded-For`). Test servers set the same property (`src/test/http.ts`).
 *
 * Forwarding headers a client can set (`x-forwarded-for`, `x-real-ip`, `cf-connecting-ip`, …) are
 * never read. `null` when the runtime exposes no peer (WebSocket upgrades under Node).
 */
export async function clientAddress(request: Request, env: ServerEnv): Promise<string | null> {
  const presented = request.headers.get(PROXY_SECRET_HEADER);
  const forwarded = request.headers.get(PROXY_CLIENT_IP_HEADER);
  if (env.AUTH_PROXY_SECRET && presented && forwarded) {
    // Hashing first makes the comparison independent of where (and whether) lengths differ.
    const [expected, actual] = await Promise.all([
      digest(env.AUTH_PROXY_SECRET),
      digest(presented),
    ]);
    if (equalBytes(actual, expected)) return forwarded;
  }

  const peer = (request as Request & { ip?: unknown }).ip;
  return typeof peer === "string" && peer !== "" ? peer : null;
}
