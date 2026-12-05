import { credentialPreview, type ProviderSnapshot } from "contracts/gateway/provider";
import { TRPCError } from "@trpc/server";
import { and, count, eq } from "drizzle-orm";

import { newId } from "platform/db/id";
import { type WorkspaceCredentialRow, workspaceCredentials } from "platform/db/schema/gateway";
import { createLimitRow } from "../limits/store";
import type { Database } from "platform/ports/types";
import { workspaceProviderSecretNamespace } from "platform/secrets/namespaces";
import type { SecretStore } from "platform/secrets/store";
import { subscriptionAdapter } from "../subscriptions/registry";

/** Upper bound on credentials per workspace provider; keeps routing reads and listings bounded. */
export const MAX_PROVIDER_CREDENTIALS = 50;

/** Display name: the owner label, else the first masked preview value. */
export function credentialDisplayName(
  credential: Pick<WorkspaceCredentialRow, "label" | "preview">,
) {
  return credential.label ?? Object.values(credential.preview)[0] ?? "Credential";
}

/** Mask every credential value for previews; raw values stay in Secret Store. */
export function maskCredentialValues(values: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(values).map(([name, value]) => [name, credentialPreview(value)]),
  );
}

/** Refuse values missing any environment variable the provider declares. */
export function assertRequiredCredentials(env: string[], values: Record<string, string>) {
  for (const name of env) {
    if (!values[name]) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Missing required credential value: ${name}`,
      });
    }
  }
}

/** Parse a stored credential payload: a JSON object of string values (others are dropped). */
export function parseCredentialValues(value: string): Record<string, string> {
  const parsed = JSON.parse(value) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Stored provider credentials must be a JSON object.");
  }
  return Object.fromEntries(
    Object.entries(parsed).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

/**
 * Decrypt one credential's values for an upstream call. Throws when the secret is missing, its KEK
 * version is not configured, or the payload is malformed: an unreadable credential needs owner or
 * operator recovery and must not be silently skipped. Values never leave the server.
 */
export async function readCredentialValues(
  deps: { db: Database; secrets: SecretStore },
  credential: Pick<WorkspaceCredentialRow, "workspaceId" | "provider" | "secretName">,
): Promise<Record<string, string>> {
  const stored = await deps.secrets.get(deps.db, {
    namespace: workspaceProviderSecretNamespace(credential.workspaceId, credential.provider),
    name: credential.secretName,
  });
  if (!stored.ok) {
    throw new Error(
      `Secret Store recovery required for provider ${credential.provider} credential (${stored.reason}).`,
    );
  }
  return parseCredentialValues(stored.value);
}

/**
 * Stored values, or `undefined` when they are missing or unreadable, so that disconnecting and
 * reconnect matching never get stuck on a broken secret.
 */
export async function readStoredValues(
  deps: { db: Database; secrets: SecretStore },
  credential: Pick<WorkspaceCredentialRow, "workspaceId" | "provider" | "secretName">,
): Promise<Record<string, string> | undefined> {
  try {
    return await readCredentialValues(deps, credential);
  } catch {
    return undefined;
  }
}

/** A provider's credential rows in creation order. */
export async function providerCredentialRows(
  db: Database,
  workspaceId: string,
  provider: string,
): Promise<WorkspaceCredentialRow[]> {
  return await db
    .select()
    .from(workspaceCredentials)
    .where(
      and(
        eq(workspaceCredentials.workspaceId, workspaceId),
        eq(workspaceCredentials.provider, provider),
      ),
    )
    .orderBy(workspaceCredentials.createdAt, workspaceCredentials.id)
    .limit(MAX_PROVIDER_CREDENTIALS);
}

/**
 * Insert a pooled credential and its secret (named after the row id) in the caller's transaction.
 * The caller must hold the provider row lock (`requireWorkspaceProvider(..., { lock: true })`) so
 * the pool cap is not raced. Fails with `PRECONDITION_FAILED` when the pool is full.
 */
export async function insertCredential(
  deps: { db: Database; secrets: SecretStore },
  args: {
    workspaceId: string;
    provider: string;
    values: Record<string, string>;
    preview: Record<string, string>;
    label?: string | null;
    account?: string | null;
    priority?: number;
    weight?: number;
  },
): Promise<WorkspaceCredentialRow> {
  const { db, secrets } = deps;
  const [pool] = await db
    .select({ count: count() })
    .from(workspaceCredentials)
    .where(
      and(
        eq(workspaceCredentials.workspaceId, args.workspaceId),
        eq(workspaceCredentials.provider, args.provider),
      ),
    );
  if ((pool?.count ?? 0) >= MAX_PROVIDER_CREDENTIALS) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `A provider can hold at most ${MAX_PROVIDER_CREDENTIALS} credentials.`,
    });
  }

  const id = newId();
  const [row] = await db
    .insert(workspaceCredentials)
    .values({
      id,
      workspaceId: args.workspaceId,
      provider: args.provider,
      preview: args.preview,
      label: args.label ?? null,
      account: args.account ?? null,
      secretName: id,
      priority: args.priority ?? 0,
      weight: args.weight ?? 1,
    })
    .returning();
  await secrets.put(db, {
    namespace: workspaceProviderSecretNamespace(args.workspaceId, args.provider),
    name: id,
    value: JSON.stringify(args.values),
    metadata: {
      kind: "provider",
      provider: args.provider,
      workspace: args.workspaceId,
      preview: args.preview,
    },
  });
  await createLimitRow(db, row!);
  return row!;
}

/**
 * Replace a credential's values (and preview) in Secret Store; the caller updates the row's
 * preview in the same transaction.
 */
export async function writeCredentialValues(
  deps: { db: Database; secrets: SecretStore },
  credential: Pick<WorkspaceCredentialRow, "workspaceId" | "provider" | "secretName">,
  values: Record<string, string>,
  preview: Record<string, string>,
): Promise<void> {
  await deps.secrets.put(deps.db, {
    namespace: workspaceProviderSecretNamespace(credential.workspaceId, credential.provider),
    name: credential.secretName,
    value: JSON.stringify(values),
    metadata: {
      kind: "provider",
      provider: credential.provider,
      workspace: credential.workspaceId,
      preview,
    },
  });
}

/** Secret Store name of a credential's adapter-declared limit key (OpenRouter management key). */
export function limitKeySecretName(credentialId: string) {
  return `${credentialId}:limit-key`;
}

/**
 * Remove a credential with its secret and limit key; its limit snapshot cascades and limit events
 * keep their captured names. For an OAuth provider with a registered flow adapter, the upstream
 * session is ended too (`endSession` = true), except when the session already ended upstream.
 * Routing cooldown and affinity keys of the credential expire on their own TTL in Valkey; the
 * credential can no longer be picked. Run inside the caller's transaction.
 */
export async function removeCredential(
  deps: { db: Database; secrets: SecretStore },
  provider: Pick<ProviderSnapshot, "credential_type" | "oauth_flow">,
  credential: WorkspaceCredentialRow,
  options: { endSession: boolean } = { endSession: true },
): Promise<void> {
  const { db, secrets } = deps;
  const adapter = options.endSession ? subscriptionAdapter(provider) : undefined;
  if (adapter) {
    const values = await readStoredValues(deps, credential);
    if (values) await adapter.endSession(deps, values);
  }

  const namespace = workspaceProviderSecretNamespace(credential.workspaceId, credential.provider);
  await secrets.remove(db, { namespace, name: limitKeySecretName(credential.id) });
  await secrets.remove(db, { namespace, name: credential.secretName });
  await db.delete(workspaceCredentials).where(eq(workspaceCredentials.id, credential.id));
}
