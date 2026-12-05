import type {
  KeyValueStore,
  RateLimitBucket,
  StoredSession,
} from "@opencoredev/loginwithchatgpt-server";
import { OPENAI_CODEX_SLUG } from "contracts/gateway/provider";
import { and, eq, inArray, sql } from "drizzle-orm";

import { newId } from "platform/db/id";
import { secretEvents, secrets } from "platform/db/schema/secrets";
import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import { subscriptionSecretNamespace } from "platform/secrets/namespaces";
import type { SecretStore } from "platform/secrets/store";
import type { SubscriptionAdapter } from "./registry";

/** Cookie that carries the signed Login with ChatGPT session ID between browser and handler. */
export const CHATGPT_SESSION_COOKIE = "lwc_chatgpt_subscription";

/** Expired sessions deleted per prune run. */
const PRUNE_BATCH = 500;

const SESSION_NAMESPACE = subscriptionSecretNamespace(OPENAI_CODEX_SLUG);

/** The `name=value` session cookie pair from a Cookie header, as stored in a credential. */
export function readSessionCookie(cookieHeader: string | null) {
  return cookieHeader
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${CHATGPT_SESSION_COOKIE}=`));
}

/**
 * Session ID inside a stored `name=value` session cookie, which is the Secret Store name of the
 * session and the Valkey key of its rate-limit bucket. The library signs cookies as
 * `<sessionId>.<signature>`; returns `undefined` for any other shape.
 */
export function chatGPTSessionId(sessionCookie: string) {
  const prefix = `${CHATGPT_SESSION_COOKIE}=`;
  if (!sessionCookie.startsWith(prefix)) return undefined;

  let signed: string;
  try {
    signed = decodeURIComponent(sessionCookie.slice(prefix.length));
  } catch {
    return undefined;
  }

  const separator = signed.lastIndexOf(".");
  return separator > 0 ? signed.slice(0, separator) : undefined;
}

/**
 * The library's session store over Secret Store: the whole stored session (device code, encrypted
 * tokens) is one secret named by the library's session ID. The library's relative TTL becomes
 * `metadata.expiresAt`; an expired session reads as absent and the prune task deletes it.
 */
export function createSessionStore(deps: {
  db: Database;
  secrets: SecretStore;
}): KeyValueStore<StoredSession> {
  return {
    async get(key) {
      const stored = await deps.secrets.get(deps.db, { namespace: SESSION_NAMESPACE, name: key });
      if (!stored.ok) return undefined;
      const expiresAt = stored.metadata?.expiresAt;
      if (expiresAt !== undefined && expiresAt <= Date.now()) return undefined;
      return JSON.parse(stored.value) as StoredSession;
    },
    async set(key, value, options) {
      await deps.secrets.put(deps.db, {
        namespace: SESSION_NAMESPACE,
        name: key,
        value: JSON.stringify(value),
        metadata: {
          kind: "subscription",
          provider: OPENAI_CODEX_SLUG,
          ...(options?.ttlMs !== undefined ? { expiresAt: Date.now() + options.ttlMs } : {}),
        },
      });
    },
    async delete(key) {
      await deps.secrets.remove(deps.db, { namespace: SESSION_NAMESPACE, name: key });
    },
  };
}

/** The library's fixed-window rate-limit counters in Valkey; they expire with their window. */
export function createRateLimitStore(kv: Kv): KeyValueStore<RateLimitBucket> {
  const bucketKey = (key: string) => `subscription:${OPENAI_CODEX_SLUG}:rate:${key}`;
  return {
    async get(key) {
      const stored = await kv.get(bucketKey(key));
      return stored === null ? undefined : (JSON.parse(stored) as RateLimitBucket);
    },
    async set(key, value, options) {
      await kv.set(bucketKey(key), JSON.stringify(value), { ttlMs: options?.ttlMs });
    },
    async delete(key) {
      await kv.delete(bucketKey(key));
    },
  };
}

/**
 * Delete sessions past `metadata.expiresAt` (bounded per run), with an audit event each. Returns
 * the number deleted.
 */
export async function pruneExpiredSessions(db: Database, now = Date.now()): Promise<number> {
  return await db.transaction(async (tx) => {
    const deleted = await tx
      .delete(secrets)
      .where(
        inArray(
          secrets.id,
          tx
            .select({ id: secrets.id })
            .from(secrets)
            .where(
              and(
                eq(secrets.namespace, SESSION_NAMESPACE),
                sql`(${secrets.metadata}->>'expiresAt')::bigint <= ${now}`,
              ),
            )
            .limit(PRUNE_BATCH),
        ),
      )
      .returning({ id: secrets.id, name: secrets.name });
    if (deleted.length > 0) {
      await tx.insert(secretEvents).values(
        deleted.map((row) => ({
          id: newId(),
          secretId: row.id,
          namespace: SESSION_NAMESPACE,
          name: row.name,
          type: "deleted" as const,
          metadata: { reason: "expired" },
        })),
      );
    }
    return deleted.length;
  });
}

/**
 * Login with ChatGPT device flow. Credentials hold the session cookie; ending a session deletes
 * the stored session as the library's logout does. Its rate-limit bucket is a Valkey key that
 * expires with its window, so it needs no explicit deletion.
 */
export const chatGPTDeviceAdapter: SubscriptionAdapter = {
  async endSession(deps, credentials) {
    const sessionId = credentials.sessionCookie && chatGPTSessionId(credentials.sessionCookie);
    if (!sessionId) return;
    await deps.secrets.remove(deps.db, { namespace: SESSION_NAMESPACE, name: sessionId });
  },
};
