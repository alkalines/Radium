import { createTRPCClient, httpLink, TRPCClientError, type TRPCClient } from "@trpc/client";
import type { AppRouter } from "server/trpc";

/** Largest response accepted by the one-shot authentication and pairing client. */
const MAX_HTTP_RESPONSE_BYTES = 32 * 1024;

/** A tRPC client of packages/server, typed by its router. */
export type ServerClient = TRPCClient<AppRouter>;

/** Fetch signature of the one-shot HTTP client and its test seam. */
export type WorkerFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** The tRPC HTTP endpoint of a server origin. */
export function trpcUrl(serverUrl: string): string {
  return `${serverUrl}/api/trpc`;
}

/** The tRPC WebSocket endpoint of a server origin (`wss:` for `https:`). */
export function socketUrl(serverUrl: string): string {
  const url = new URL("/api/ws", serverUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
}

/** The tRPC code of a server refusal (`UNAUTHORIZED`, `CONFLICT`, …); `undefined` for transport failures. */
export function trpcErrorCode(error: unknown): string | undefined {
  if (!(error instanceof TRPCClientError)) return undefined;
  const code: unknown = error.data?.code;
  return typeof code === "string" ? code : undefined;
}

/**
 * A client for single calls outside the control connection: machine authentication (public) and
 * pairing (`token` adds the Worker's bearer access token). Each request refuses redirects, is
 * bounded in time (`timeoutMs`, default 10 s) and in response size, so a hostile or broken origin
 * cannot stall or flood setup.
 */
export function createHttpClient(
  serverUrl: string,
  options: { fetchImpl?: WorkerFetch; timeoutMs?: number; token?: string } = {},
): ServerClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  return createTRPCClient<AppRouter>({
    links: [
      httpLink({
        url: trpcUrl(serverUrl),
        headers: options.token ? { authorization: `Bearer ${options.token}` } : {},
        fetch: async (input, init) => {
          const timeout = AbortSignal.timeout(timeoutMs);
          const response = await fetchImpl(input, {
            ...(init as RequestInit),
            redirect: "error",
            signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
          });
          return new Response(await readBoundedBody(response), {
            status: response.status,
            headers: response.headers,
          });
        },
      }),
    ],
  });
}

async function readBoundedBody(response: Response): Promise<Uint8Array<ArrayBuffer>> {
  const contentLength = response.headers.get("content-length");
  if (contentLength && Number(contentLength) > MAX_HTTP_RESPONSE_BYTES) {
    await response.body?.cancel();
    throw new Error("Response is too large");
  }

  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    // Content-Length is only an early rejection; enforce the same bound while streaming.
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_HTTP_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error("Response is too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
