import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  createTRPCClient,
  createWSClient,
  httpSubscriptionLink,
  type TRPCClientErrorLike,
  wsLink,
} from "@trpc/client";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import crossws from "crossws/adapters/bun";
import { EventSource } from "eventsource";
import { z } from "zod";

import { trackSocketLifecycle, type Services } from "../http/services";
import { createTestUser, getTestServices } from "../test/auth";
import { uniqueKey } from "../test/services";
import { createContext } from "platform/trpc/context";
import { publicProcedure, router } from "platform/trpc/init";
import { createTRPCWebSocketHooks } from "platform/trpc/ws-bridge";
import { invalidate } from "platform/live/invalidations";
import { appendToLog, type LiveTopic } from "platform/live/log";
import { liveRouter } from "platform/live/router";
import { SESSION_ENDED_CLOSE_CODE } from "platform/live/sockets";
import { type LiveEvent, liveInput, liveSubscription } from "platform/live/subscription";

function probeTopic(name: string): LiveTopic {
  return { name, maxLen: 100, ttlMs: 60_000 };
}

// `probe` follows any topic from its start; only this test server mounts it.
const testRouter = router({
  live: liveRouter,
  probe: publicProcedure
    .input(liveInput.extend({ topic: z.string() }))
    .subscription(({ ctx, input, signal }) =>
      liveSubscription(ctx, {
        topic: probeTopic(input.topic),
        lastEventId: input.lastEventId,
        from: "start",
        signal,
        parse: (data) => data,
      }),
    ),
});
type TestRouter = typeof testRouter;

let services: Services;
let server: ReturnType<typeof Bun.serve>;
let sockets: ReturnType<typeof createTRPCWebSocketHooks<TestRouter>>["server"];
let socketOpens = 0;
let sseRequests = 0;
const cutSseStreams = new Set<() => void>();

beforeAll(async () => {
  services = await getTestServices();
  const bridge = createTRPCWebSocketHooks({
    router: testRouter,
    createContext: async ({ request, connectionParams, socket }) => {
      socketOpens++;
      await trackSocketLifecycle(services, socket, connectionParams?.token);
      return createContext(services, { request, connectionParams });
    },
  });
  sockets = bridge.server;
  const ws = crossws({ hooks: bridge.hooks });

  server = Bun.serve({
    port: 0,
    websocket: ws.websocket,
    async fetch(request, bunServer) {
      if (request.headers.get("upgrade") === "websocket")
        return ws.handleUpgrade(request, bunServer);

      const response = await fetchRequestHandler({
        endpoint: "/api/trpc",
        req: request,
        router: testRouter,
        createContext: () => createContext(services, { request, connectionParams: null }),
      });
      if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
        return response;
      }

      // An SSE stream the test can cut like a dropped connection.
      sseRequests++;
      const reader = response.body.getReader();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const cut = () => {
            cutSseStreams.delete(cut);
            controller.close();
            void reader.cancel();
          };
          cutSseStreams.add(cut);
        },
        async pull(controller) {
          const { done, value } = await reader.read();
          if (done) controller.close();
          else controller.enqueue(value);
        },
        cancel: (reason) => reader.cancel(reason),
      });
      return new Response(body, { status: response.status, headers: response.headers });
    },
  });
});

afterAll(async () => {
  await server.stop(true);
});

function wsClient(cookie?: string, connectionParams?: Record<string, string>) {
  // Bun's WebSocket accepts upgrade headers (the session cookie), as a browser sends its own.
  class WebSocketWithHeaders extends WebSocket {
    constructor(url: string | URL) {
      super(url, { headers: cookie ? { cookie } : {} } as unknown as string[]);
    }
  }
  const socket = createWSClient({
    url: `ws://localhost:${server.port}/api/ws`,
    connectionParams,
    retryDelayMs: () => 20,
    WebSocket: WebSocketWithHeaders,
  });
  return { socket, client: createTRPCClient<TestRouter>({ links: [wsLink({ client: socket })] }) };
}

function sseClient(cookie?: string) {
  // The fetch-backed EventSource carries the session cookie a browser would send.
  class EventSourceWithCookie extends EventSource {
    constructor(url: string | URL) {
      super(
        url,
        cookie
          ? {
              fetch: (input, init) =>
                fetch(input, { ...init, headers: { ...init.headers, cookie } }),
            }
          : undefined,
      );
    }
  }
  return createTRPCClient<TestRouter>({
    links: [
      httpSubscriptionLink({
        url: `http://localhost:${server.port}/api/trpc`,
        EventSource: EventSourceWithCookie,
      }),
    ],
  });
}

/** Subscription callbacks recording entries, with promises for "n entries seen" and the end. */
function collector<T>() {
  const entries: { id: string; data: T }[] = [];
  const syncs: { id: string; reset: boolean }[] = [];
  const waiters = new Set<() => void>();
  const end = Promise.withResolvers<void>();

  return {
    entries,
    syncs,
    ended: end.promise,
    handlers: {
      onData({ id, data }: { id: string; data: LiveEvent<T> }) {
        if (data.type === "sync") syncs.push({ id, reset: data.reset });
        else entries.push({ id, data: data.data });
        for (const waiter of waiters) waiter();
      },
      onComplete: () => end.resolve(),
      onError: (error: TRPCClientErrorLike<TestRouter>) => end.reject(error),
    },
    /** Resolves once `condition` holds, re-checked on every event. */
    until(condition: () => boolean) {
      const { promise, resolve } = Promise.withResolvers<void>();
      const check = () => {
        if (!condition()) return;
        waiters.delete(check);
        resolve();
      };
      waiters.add(check);
      check();
      return promise;
    },
  };
}

async function append(topic: string, values: string[], close = false) {
  for (const value of values) {
    await appendToLog(services.ports.kv, probeTopic(topic), [value], {
      close: close && value === values.at(-1),
    });
  }
}

describe.each([
  [
    "WebSocket",
    () => wsClient().client,
    () => sockets.clients.forEach((socket) => socket.close(1012)),
  ],
  ["SSE", sseClient, () => cutSseStreams.forEach((cut) => cut())],
] as const)("over %s", (_transport, createClient, disconnect) => {
  test("a subscription resumes after a forced disconnect without gaps or duplicates", async () => {
    const topic = uniqueKey("resume");
    const client = createClient();
    const connectionsBefore = socketOpens + sseRequests;

    const seen = collector<string>();
    const subscription = client.probe.subscribe({ topic }, seen.handlers);

    await append(topic, ["a", "b", "c"]);
    await seen.until(() => seen.entries.length === 3);

    disconnect();
    // Appended while the client is (re)connecting: they must arrive once, after "c".
    await append(topic, ["d", "e", "f"]);
    await seen.until(() => seen.entries.length >= 6);
    await append(topic, ["end"], true);
    await seen.ended;

    expect(seen.entries.map((entry) => entry.data)).toEqual(["a", "b", "c", "d", "e", "f", "end"]);
    expect(new Set(seen.entries.map((entry) => entry.id)).size).toBe(7);
    expect(seen.syncs.every((sync) => !sync.reset)).toBe(true);
    // The client really reconnected.
    expect(socketOpens + sseRequests - connectionsBefore).toBeGreaterThanOrEqual(2);
    subscription.unsubscribe();
  }, 20_000);
});

test("a resume point the log no longer retains yields a reset", async () => {
  const topic = uniqueKey("reset");
  await append(topic, ["old"]);
  const stale = "1-0";
  const { client, socket } = wsClient();

  const seen = collector<string>();
  const subscription = client.probe.subscribe({ topic, lastEventId: stale }, seen.handlers);
  await seen.until(() => seen.entries.length === 1);

  expect(seen.syncs).toEqual([{ id: expect.any(String), reset: true }]);
  expect(seen.entries.map((entry) => entry.data)).toEqual(["old"]);
  subscription.unsubscribe();
  await socket.close();
});

test("the invalidation feed delivers only the signed-in user's keys", async () => {
  const [user, other] = await Promise.all([createTestUser(), createTestUser()]);
  const { client, socket } = wsClient(user.headers.get("cookie")!);

  const seen = collector<{ keys: { path: string[] }[] }>();
  const subscription = client.live.invalidations.subscribe({}, seen.handlers);
  await seen.until(() => seen.syncs.length === 1);

  await invalidate(services.ports.kv, [other.id], [{ path: ["other"] }]);
  await invalidate(services.ports.kv, [user.id, user.id], [{ path: ["workspaces", "list"] }]);
  await seen.until(() => seen.entries.length === 1);

  expect(seen.syncs[0]?.reset).toBe(false);
  expect(seen.entries.map((entry) => entry.data)).toEqual([
    { keys: [{ path: ["workspaces", "list"] }] },
  ]);
  subscription.unsubscribe();
  await socket.close();
});

test("the invalidation feed refuses signed-out sockets", async () => {
  const { client, socket } = wsClient();
  const seen = collector();
  client.live.invalidations.subscribe({}, seen.handlers);

  await expect(seen.ended).rejects.toThrow("Not signed in.");
  await socket.close();
});

test("signing out closes the session's sockets and ends their subscriptions", async () => {
  const user = await createTestUser();
  const { client, socket } = wsClient(user.headers.get("cookie")!);

  const seen = collector();
  client.live.invalidations.subscribe({}, seen.handlers);
  await seen.until(() => seen.syncs.length === 1);

  const closed = Promise.withResolvers<number>();
  socket.connection?.ws.addEventListener("close", (event) => closed.resolve(event.code));
  await services.auth.api.signOut({ headers: user.headers });

  // The socket closes with the session code; wsLink reconnects without a valid session and the
  // resubscribe is refused.
  expect(await closed.promise).toBe(SESSION_ENDED_CLOSE_CODE);
  await expect(seen.ended).rejects.toThrow("Not signed in.");
  await socket.close();
});

test("a socket with a session cookie and a bogus worker token still closes on sign-out", async () => {
  const user = await createTestUser();
  const { client, socket } = wsClient(user.headers.get("cookie")!, { token: "bogus" });

  const seen = collector();
  client.live.invalidations.subscribe({}, seen.handlers);
  await seen.until(() => seen.syncs.length === 1);

  const closed = Promise.withResolvers<number>();
  socket.connection?.ws.addEventListener("close", (event) => closed.resolve(event.code));
  await services.auth.api.signOut({ headers: user.headers });

  expect(await closed.promise).toBe(SESSION_ENDED_CLOSE_CODE);
  await expect(seen.ended).rejects.toThrow("Not signed in.");
  await socket.close();
});

test("an SSE invalidation subscription stops delivering after sign-out", async () => {
  const user = await createTestUser();
  const client = sseClient(user.headers.get("cookie")!);

  const seen = collector<{ keys: { path: string[] }[] }>();
  const subscription = client.live.invalidations.subscribe({}, seen.handlers);
  await seen.until(() => seen.syncs.length === 1);

  await invalidate(services.ports.kv, [user.id], [{ path: ["before-sign-out"] }]);
  await seen.until(() => seen.entries.length === 1);

  await services.auth.api.signOut({ headers: user.headers });
  // The follow ends server-side; the client either completes or is refused on resubscribe.
  await seen.ended.catch(() => undefined);

  await invalidate(services.ports.kv, [user.id], [{ path: ["after-sign-out"] }]);
  subscription.unsubscribe();
  expect(seen.entries.map((entry) => entry.data)).toEqual([
    { keys: [{ path: ["before-sign-out"] }] },
  ]);
});
