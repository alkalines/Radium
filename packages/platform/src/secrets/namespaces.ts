/**
 * Secret Store namespaces and metadata. The strings are bound into every secret's AAD, so they are
 * kept exactly as the Convex backend wrote them (invariant 2); changing a builder makes existing
 * secrets undecryptable.
 *
 * The legacy pre-workspace forms (`provider:{p}`, `balance:{b}:tools`, `mcp:{id}`) are not ported:
 * the Convex `migrations.ts` backfill moves them to the workspace forms, and the new server only
 * reads workspace namespaces. Rows still under them are copied verbatim but unreachable.
 */

/** Every namespace the server reads or writes. */
export type SecretNamespace =
  | `workspace:${string}:provider:${string}`
  | `workspace:${string}:tools`
  | `workspace:${string}:mcp:${string}`
  | `workspace:${string}:telemetry:${string}`
  | `subscription:${string}`
  | typeof E2EE_CUSTODY_NAMESPACE;

/**
 * Plaintext metadata stored beside a secret. `preview` holds masked display values only (write-only
 * credentials never return their value to clients).
 */
export type SecretMetadata = {
  kind: "provider" | "exa" | "mcp" | "e2ee" | "subscription";
  preview?: Record<string, string>;
  provider?: string;
  workspace?: string;
  mcpServer?: string;
  /**
   * Subscription sessions only: epoch ms after which the session reads as absent; the prune task
   * deletes expired rows.
   */
  expiresAt?: number;
};

/** The kinds of audit events the store records. */
export type SecretEventType = "created" | "updated" | "deleted" | "rotated";

/** Name of the Exa API key inside {@link workspaceExaSecretNamespace}. */
export const EXA_SECRET_NAME = "exa";

/** Name of the bearer token inside {@link workspaceMcpSecretNamespace}. */
export const MCP_SECRET_NAME = "bearer";

const E2EE_CUSTODY_NAMESPACE = "e2ee:custody";

/** The deployment-wide E2EE migration custody seed (base64url, 32 bytes). */
export const E2EE_CUSTODY_SECRET = { namespace: E2EE_CUSTODY_NAMESPACE, name: "seed" } as const;

/** Workspace-scoped provider credentials and limit keys, one namespace per provider. */
export function workspaceProviderSecretNamespace(
  workspace: string,
  provider: string,
): SecretNamespace {
  return `workspace:${workspace}:provider:${provider}`;
}

/** Workspace-scoped tool credentials (the Exa API key). */
export function workspaceExaSecretNamespace(workspace: string): SecretNamespace {
  return `workspace:${workspace}:tools`;
}

/** Workspace-scoped MCP credentials; the server id stays in the namespace to avoid collisions. */
export function workspaceMcpSecretNamespace(workspace: string, server: string): SecretNamespace {
  return `workspace:${workspace}:mcp:${server}`;
}

/** Telemetry export destination headers: one JSON header map per destination. */
export function workspaceTelemetrySecretNamespace(
  workspace: string,
  destination: string,
): SecretNamespace {
  return `workspace:${workspace}:telemetry:${destination}`;
}

/**
 * Login-flow session state of a subscription provider (ChatGPT tokens), one secret per library
 * session id. New in the Postgres server (Convex kept it in plaintext `subscription_state` rows).
 */
export function subscriptionSecretNamespace(provider: string): SecretNamespace {
  return `subscription:${provider}`;
}
