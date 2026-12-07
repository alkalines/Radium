import { createWebSocketProxy } from "crossws";
import { defineWebSocketHandler } from "nitro";

import { serverOrigin } from "../lib/server-origin";

/**
 * `/api/ws`: relays the Tab's WebSocket to packages/server, so subscriptions use the page's origin
 * like every other `/api` call. TanStack Start routes cannot upgrade, so this is a Nitro route
 * (`nitro({ routes })` in `vite.config.mts`). It costs one extra hop per frame; a reverse proxy that
 * routes `/api/*` to the server directly skips it.
 */
export default defineWebSocketHandler(
  createWebSocketProxy({
    // The query carries tRPC's `connectionParams=1` (Workers send their token as the first
    // message); without it the server would read that message as a call.
    target: (peer) => {
      const target = new URL("/api/ws", serverOrigin());
      target.search = new URL(peer.request.url).search;
      target.protocol = target.protocol === "https:" ? "wss:" : "ws:";
      return target;
    },
    // The proxy forwards no request headers by itself. The server authenticates the socket from the
    // session cookie, checks the browser's Origin against X-Forwarded-Host and, with
    // AUTH_PROXY_SECRET, attributes the socket to the client address named next to the secret, as
    // `proxyToServer` does for HTTP (`src/lib/server-proxy.ts`). The relay sends no client copy
    // of those headers.
    headers: (peer) => {
      const incoming = peer.request.headers;
      const url = new URL(peer.request.url);
      const headers: Record<string, string> = {
        "x-forwarded-host": incoming.get("host") ?? url.host,
        "x-forwarded-proto": url.protocol === "https:" ? "https" : "http",
      };
      for (const name of ["origin", "cookie", "user-agent"]) {
        const value = incoming.get(name);
        if (value) headers[name] = value;
      }

      const proxySecret = process.env.AUTH_PROXY_SECRET;
      const clientIp = relayClientAddress(incoming, peer.remoteAddress);
      if (proxySecret && clientIp) {
        headers["x-radium-proxy-secret"] = proxySecret;
        headers["x-radium-proxy-client-ip"] = clientIp;
      }
      return headers;
    },
  }),
);

/**
 * The socket peer, or the first `X-Forwarded-For` entry when `AUTH_TRUST_X_FORWARDED_FOR=true`
 * (only correct behind a reverse proxy that overwrites it), matching `getRequestIP` in
 * `proxyToServer`.
 */
function relayClientAddress(headers: Headers, peerAddress: string | undefined): string | null {
  if (process.env.AUTH_TRUST_X_FORWARDED_FOR === "true") {
    const forwarded = headers.get("x-forwarded-for")?.split(",", 1)[0]?.trim();
    if (forwarded) return forwarded;
  }
  return peerAddress || null;
}
