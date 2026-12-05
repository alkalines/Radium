import { and, eq, isNull } from "drizzle-orm";

import { apiKeys } from "platform/db/schema/gateway";
import { workspaces } from "platform/db/schema/workspaces";
import type { Database } from "platform/ports/types";

/**
 * SHA-512 hex of a Gateway key. Kept from Convex so imported keys keep working; keys are 144 bits
 * of randomness, so a fast unsalted hash is enough to make a database leak useless.
 */
export async function hashGatewayKey(key: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-512", new TextEncoder().encode(key));
  return Buffer.from(digest).toString("hex");
}

/** A fresh `rad-sk-…` key (24 random bytes, base64url) and its masked preview. */
export function generateGatewayKey(): { key: string; preview: string } {
  const body = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url");
  return { key: `rad-sk-${body}`, preview: `rad-sk-…${body.slice(-4)}` };
}

/** The identity behind a valid Gateway key, for one request. */
export type GatewayKeyIdentity = {
  apiKeyId: string;
  workspaceId: string;
  /** Usage is attributed to the workspace owner for direct calls. */
  ownerId: string;
  name: string;
  /** Worker whose Gateway access this key is, if any. */
  workerId: string | null;
  /** `off` keeps this key's requests out of Gateway capture. */
  telemetry: "workspace" | "off";
};

/**
 * Why a key was refused. Only `worker_key_deleted` carries a message meant for the caller; every
 * other refusal answers the same generic error so keys cannot be probed.
 */
export type GatewayKeyRefusal =
  | { reason: "invalid" }
  | { reason: "worker_key_deleted"; message: string };

/**
 * Resolve a bearer key to its workspace in one indexed read (hash ⋈ workspace). Refuses unknown
 * and revoked keys and keys of archived workspaces. Re-read on every request: revocation and
 * archive take effect on the next call, with no cache to invalidate.
 */
export async function authenticateGatewayKey(
  db: Database,
  key: string,
): Promise<{ ok: true; identity: GatewayKeyIdentity } | ({ ok: false } & GatewayKeyRefusal)> {
  if (!key) return { ok: false, reason: "invalid" };

  const [row] = await db
    .select({
      id: apiKeys.id,
      name: apiKeys.name,
      revokedAt: apiKeys.revokedAt,
      workerId: apiKeys.workerId,
      telemetry: apiKeys.telemetry,
      workspaceId: workspaces.id,
      ownerId: workspaces.ownerId,
    })
    .from(apiKeys)
    .innerJoin(
      workspaces,
      and(eq(workspaces.id, apiKeys.workspaceId), isNull(workspaces.archivedAt)),
    )
    .where(eq(apiKeys.hash, await hashGatewayKey(key)))
    .limit(1);

  if (!row) return { ok: false, reason: "invalid" };
  if (row.revokedAt) {
    // A Worker's revoked key is the one refusal worth explaining: the operator of that machine
    // needs to know the key was deleted on purpose, and by whom it can be replaced.
    if (row.workerId) {
      return {
        ok: false,
        reason: "worker_key_deleted",
        message:
          "The Gateway key of this Worker was deleted. The workspace owner can issue a new key in Settings → Workers.",
      };
    }
    return { ok: false, reason: "invalid" };
  }

  return {
    ok: true,
    identity: {
      apiKeyId: row.id,
      workspaceId: row.workspaceId,
      ownerId: row.ownerId,
      name: row.name,
      workerId: row.workerId,
      telemetry: row.telemetry,
    },
  };
}

/** Bearer token of an `Authorization: Bearer …` header, or `null`. */
export function bearerToken(headers: Headers): string | null {
  const header = headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() || null;
}
