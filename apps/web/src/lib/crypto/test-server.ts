import type { ServerClient } from "@/lib/trpc";

/** One procedure call a fake server received: `path` is dotted (`e2ee.chatKeys`). */
export type ServerCall = { path: string; kind: "query" | "mutate"; input: unknown };

/**
 * A `ServerClient` stand-in for crypto tests: every `client.<router>.<procedure>.query(input)` or
 * `.mutate(input)` resolves to `handle({ path, kind, input })`.
 */
export function fakeServerClient(handle: (call: ServerCall) => unknown): ServerClient {
  const at = (path: string[]): unknown =>
    new Proxy(() => {}, {
      get: (_, key) => {
        // Not a thenable: `await` on a router node must not call into the proxy.
        if (typeof key === "symbol" || key === "then") return undefined;
        if (key === "query" || key === "mutate") {
          return async (input: unknown) => handle({ path: path.join("."), kind: key, input });
        }
        return at([...path, key]);
      },
    });
  return at([]) as ServerClient;
}
