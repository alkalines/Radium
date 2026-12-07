import { RedisClient } from "bun";

/**
 * A local stand-in for an Upstash-compatible Redis REST endpoint, backed by the real Valkey the
 * dev services provide. It speaks exactly the two shapes the edge ports adapter uses — one JSON
 * command array per `POST /` (replying `{result}`/`{error}`) and `POST /subscribe/<channel>`
 * streaming SSE lines (`data: subscribe,…`, then `data: message,…`) — so the edge adapter can be
 * tested against real Valkey semantics (streams, Lua, TTLs) without a hosted Redis. It is a test
 * harness only; production edge deployments point `REDIS_REST_URL` at a real REST endpoint.
 */

export interface FakeRestRedis {
  /** REST base URL to configure as `REDIS_REST_URL`. */
  url: string;
  token: string;
  stop(): Promise<void>;
}

/** Starts the fake REST endpoint over the Valkey at `valkeyUrl` on an ephemeral port. */
export async function startFakeRestRedis(valkeyUrl: string): Promise<FakeRestRedis> {
  const token = "test-rest-token";
  const redis = new RedisClient(valkeyUrl);
  const subscribers = new Set<RedisClient>();

  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      if (request.headers.get("authorization") !== `Bearer ${token}`) {
        return Response.json({ error: "ERR invalid token" }, { status: 401 });
      }

      const { pathname } = new URL(request.url);

      if (pathname === "/" && request.method === "POST") {
        const body: unknown = await request.json().catch(() => undefined);
        if (!Array.isArray(body) || body.length === 0 || typeof body[0] !== "string") {
          return Response.json({ error: "ERR invalid command" }, { status: 400 });
        }
        const [command, ...args] = body as [string, ...unknown[]];
        try {
          const result = await redis.send(
            command,
            args.map((arg) => (typeof arg === "string" ? arg : String(arg))),
          );
          return Response.json({ result });
        } catch (error) {
          return Response.json({ error: error instanceof Error ? error.message : String(error) });
        }
      }

      if (pathname.startsWith("/subscribe/")) {
        const channel = decodeURIComponent(pathname.slice("/subscribe/".length));
        const subscriber = await redis.duplicate();
        subscribers.add(subscriber);
        let controller: ReadableStreamDefaultController<string> | undefined;
        const body = new ReadableStream<string>({
          start(stream) {
            controller = stream;
            stream.enqueue(`data: subscribe,${channel},1\n`);
          },
          cancel() {
            subscribers.delete(subscriber);
            void subscriber.unsubscribe(channel).catch(() => {});
            subscriber.close();
          },
        });
        await subscriber.subscribe(channel, (message) => {
          controller?.enqueue(`data: message,${channel},${message}\n`);
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }

      return Response.json({ error: "ERR unknown endpoint" }, { status: 404 });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    token,
    async stop() {
      for (const subscriber of subscribers) subscriber.close();
      subscribers.clear();
      redis.close();
      await server.stop(true);
    },
  };
}
