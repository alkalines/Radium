import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { z } from "zod";

import type { ServerEnv } from "../env";
import { createBlobs, type Blobs } from "./blobs";
import { createBus, type Bus, type PubSubConnection } from "./bus";
import { createKv } from "./kv";
import type { Ports } from "./types";

/**
 * The edge adapter (Cloudflare Workers / Vercel): the same ports over transports that need no
 * long-lived TCP connection. Postgres runs through postgres-js against a pooled endpoint — on
 * Cloudflare the Hyperdrive binding's connection string (transaction pooling, so the interactive
 * `db.transaction` calls the domains use keep working); Neon-class HTTP drivers are not used
 * because they cannot run interactive transactions. Valkey runs over the HTTP REST API
 * (Upstash-compatible): one JSON command per request, and pub/sub over the REST subscribe
 * endpoint's SSE stream. Blobs must be the `s3` driver (R2-class): edge isolates have no
 * filesystem. Jobs are not run here at all — see the scheduled drain in `packages/server`.
 */

/** The slice of `fetch` the REST client uses, so tests can substitute a stub without the full surface. */
export type FetchImpl = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** One Upstash-compatible REST reply: `{result}` on success, `{error}` on failure. */
const restReplySchema = z.object({
  result: z.unknown().optional(),
  error: z.string().optional(),
});

/** The parts of the Cloudflare `env` bindings an edge isolate exposes on `globalThis`. */
const cloudflareEnvSchema = z.looseObject({
  HYPERDRIVE: z.looseObject({ connectionString: z.string().min(1) }).optional(),
});

/** The HTTP Redis client: the raw command sender plus the bus connection, over `fetch`. */
export interface RedisRestClient extends Required<
  Pick<PubSubConnection, "publish" | "subscribe" | "unsubscribe">
> {
  command(command: string, args: string[]): Promise<unknown>;
  /** Aborts every open subscribe stream. */
  close(): void;
}

export interface RedisRestConfig {
  /** REST endpoint origin, e.g. `https://eu1-….upstash.io` (no trailing path). */
  url: string;
  token: string;
  fetchImpl?: FetchImpl;
}

/** Creates the HTTP Redis client used by the edge KV and bus adapters. */
export function createRedisRestClient({
  url,
  token,
  fetchImpl = fetch,
}: RedisRestConfig): RedisRestClient {
  const baseUrl = url.replace(/\/+$/, "");
  const headers = { authorization: `Bearer ${token}` };
  const subscriptions = new Map<string, AbortController>();

  async function command(commandName: string, args: string[]): Promise<unknown> {
    const response = await fetchImpl(baseUrl, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify([commandName, ...args]),
    });
    const reply = restReplySchema.safeParse(await response.json().catch(() => undefined));
    if (reply.success && reply.data.error !== undefined) throw new Error(reply.data.error);
    if (!reply.success || !response.ok) {
      throw new Error(`Redis REST ${commandName} failed with HTTP ${response.status}`);
    }
    return reply.data.result ?? null;
  }

  /** Reads one subscribe stream: confirms when the subscription lands, then delivers messages. */
  async function pump(
    body: ReadableStream<Uint8Array>,
    channel: string,
    deliver: (message: string) => void,
    signal: AbortSignal,
    confirmed: PromiseWithResolvers<void>,
  ): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffered = "";

    function onLine(line: string) {
      if (!line.startsWith("data:")) return;
      const text = line.slice("data:".length).replace(/^ /, "");
      const kindEnd = text.indexOf(",");
      const channelEnd = kindEnd === -1 ? -1 : text.indexOf(",", kindEnd + 1);
      if (channelEnd === -1) return;
      const kind = text.slice(0, kindEnd);
      if (kind === "subscribe") {
        confirmed.resolve();
        return;
      }
      if (kind === "message") deliver(text.slice(channelEnd + 1));
    }

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffered += decoder.decode(value, { stream: true });
        const lines = buffered.split("\n");
        buffered = lines.pop() ?? "";
        for (const line of lines) onLine(line.replace(/\r$/, ""));
      }
    } catch (error) {
      if (!signal.aborted) confirmed.reject(error);
    } finally {
      reader.releaseLock();
    }
    confirmed.reject(new Error(`Redis REST subscribe to ${channel} ended before it was confirmed`));
  }

  return {
    command,

    publish: (channel, message) => command("PUBLISH", [channel, message]),

    async subscribe(channel, deliver) {
      const controller = new AbortController();
      subscriptions.set(channel, controller);
      const response = await fetchImpl(`${baseUrl}/subscribe/${encodeURIComponent(channel)}`, {
        method: "POST",
        headers: { ...headers, accept: "text/event-stream" },
        signal: controller.signal,
      }).catch((error: unknown) => {
        subscriptions.delete(channel);
        throw error;
      });
      if (!response.ok || response.body === null) {
        subscriptions.delete(channel);
        throw new Error(`Redis REST subscribe to ${channel} failed with HTTP ${response.status}`);
      }

      const confirmed = Promise.withResolvers<void>();
      // A rejection after confirmation is a dropped stream: createBus surfaces the subscribe
      // failure only before confirmation; afterwards the log followers' poll is the fallback.
      void pump(response.body, channel, deliver, controller.signal, confirmed).catch(() => {});
      return confirmed.promise;
    },

    async unsubscribe(channel) {
      subscriptions.get(channel)?.abort();
      subscriptions.delete(channel);
    },

    close() {
      for (const controller of subscriptions.values()) controller.abort();
      subscriptions.clear();
    },
  };
}

/** The Hyperdrive connection string Nitro/Cloudflare exposes to the isolate, when present. */
function hyperdriveConnectionString(): string | undefined {
  const globals = globalThis as Record<string, unknown>;
  const parsed = cloudflareEnvSchema.safeParse(globals["__env__"]);
  return parsed.success ? parsed.data.HYPERDRIVE?.connectionString : undefined;
}

export interface EdgePortsOptions {
  /** Overrides the Postgres connection string (tests); defaults to Hyperdrive, then `DATABASE_URL`. */
  connectionString?: string;
  fetchImpl?: FetchImpl;
}

/** Edge adapter: postgres-js (Hyperdrive/pooled) for the database, HTTP Redis for kv/bus, `s3` blobs. */
export async function createEdgePorts(
  env: ServerEnv,
  options: EdgePortsOptions = {},
): Promise<Ports> {
  if (env.REDIS_REST_URL === undefined || env.REDIS_REST_TOKEN === undefined) {
    throw new Error("REDIS_REST_URL and REDIS_REST_TOKEN are required by the edge ports adapter");
  }
  if (env.BLOBS_DRIVER !== "s3") {
    throw new Error(
      "The edge ports adapter requires BLOBS_DRIVER=s3 (R2-class storage; no local filesystem)",
    );
  }

  const connectionString =
    options.connectionString ?? hyperdriveConnectionString() ?? env.DATABASE_URL;
  // Hyperdrive pools in transaction mode, so a small max keeps each isolate's footprint bounded
  // while interactive transactions (one pinned connection each) keep working. `fetch_types`
  // stays on: several columns are Postgres arrays.
  const sql = postgres(connectionString, {
    max: 5,
    connection: { application_name: "radium-edge" },
  });
  const redis = createRedisRestClient({
    url: env.REDIS_REST_URL,
    token: env.REDIS_REST_TOKEN,
    fetchImpl: options.fetchImpl,
  });
  const blobs: Blobs = createBlobs(env);
  const bus: Bus = createBus(redis);

  return {
    db: drizzle({ client: sql }),
    kv: createKv((command, args) => redis.command(command, args)),
    bus,
    blobs,

    async close() {
      redis.close();
      await Promise.all([sql.end(), blobs.dispose()]);
    },
  };
}
