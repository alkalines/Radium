import type { Server } from "bun";

/**
 * Serves `fetch` (a Hono app's `app.fetch`) on a random local port with plain `Bun.serve`, exposing
 * the socket peer as `request.ip` the way srvx does under Nitro, so `clientAddress` sees the same
 * request shape in tests as in production. Stop it with `server.stop(true)`.
 */
export function serveForTests(
  fetch: (request: Request) => Response | Promise<Response>,
): Server<undefined> {
  return Bun.serve({
    port: 0,
    fetch(request, server) {
      Object.defineProperty(request, "ip", {
        enumerable: true,
        configurable: true,
        get: () => server.requestIP(request)?.address,
      });
      return fetch(request);
    },
  });
}
