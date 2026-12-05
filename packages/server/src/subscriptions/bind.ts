import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";

import { type WorkspaceCredentialRow, workspaceCredentials } from "platform/db/schema/gateway";
import {
  insertCredential,
  providerCredentialRows,
  readStoredValues,
  removeCredential,
  writeCredentialValues,
} from "../gateway/credentials";
import { requireWorkspaceProvider } from "../gateway/providers";
import { recordLoginPlan } from "../limits/store";
import type { Database } from "platform/ports/types";
import type { SecretStore } from "platform/secrets/store";
import { subscriptionAdapter } from "./registry";

type Deps = { db: Database; secrets: SecretStore };

/** The row whose stored values equal `values` exactly, if any. */
async function findCredentialByValues(
  deps: Deps,
  rows: WorkspaceCredentialRow[],
  values: Record<string, string>,
) {
  const names = Object.keys(values);
  for (const row of rows) {
    const stored = await readStoredValues(deps, row);
    if (!stored || Object.keys(stored).length !== names.length) continue;
    if (names.every((name) => stored[name] === values[name])) return row;
  }
  return undefined;
}

/**
 * Bind an upstream OAuth/subscription session to a workspace after a provider's login flow
 * completes. `credentials` are the values the flow stores for that session; binding the same
 * values again only refreshes the preview. A new session for an already connected upstream
 * `account` replaces that account's values and ends the replaced session through the flow's
 * adapter; any other session adds a credential to the pool. One transaction with the provider
 * row locked, so concurrent logins cannot overfill or double-bind a pool.
 */
export async function bindOAuthCredential(
  deps: Deps,
  args: {
    workspaceId: string;
    provider: string;
    account?: string;
    credentials: Record<string, string>;
    preview: Record<string, string>;
    /** Upstream plan reported at login, shown with the account's limits until live data replaces it. */
    plan?: string;
  },
): Promise<boolean> {
  return await deps.db.transaction(async (tx) => {
    const txDeps = { db: tx, secrets: deps.secrets };
    const provider = await requireWorkspaceProvider(tx, args.workspaceId, args.provider, {
      lock: true,
    });
    if (provider.snapshot.credential_type !== "oauth") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `OAuth provider ${args.provider} is not configured.`,
      });
    }

    const rows = await providerCredentialRows(tx, args.workspaceId, args.provider);
    const sessionOwner = await findCredentialByValues(txDeps, rows, args.credentials);
    if (sessionOwner) {
      const unchanged =
        JSON.stringify(sessionOwner.preview) === JSON.stringify(args.preview) &&
        (args.account === undefined || sessionOwner.account === args.account);
      if (unchanged) return false;
      await tx
        .update(workspaceCredentials)
        .set({ preview: args.preview, account: args.account ?? sessionOwner.account })
        .where(eq(workspaceCredentials.id, sessionOwner.id));
      if (args.plan) await recordLoginPlan(tx, sessionOwner.id, args.plan);
      return true;
    }

    const sameAccount =
      args.account === undefined ? undefined : rows.find((row) => row.account === args.account);
    if (!sameAccount) {
      const credential = await insertCredential(txDeps, {
        workspaceId: args.workspaceId,
        provider: args.provider,
        values: args.credentials,
        preview: args.preview,
        account: args.account,
      });
      if (args.plan) await recordLoginPlan(tx, credential.id, args.plan);
      return true;
    }

    // Reconnecting an account: keep its row (label, routing state) and end the replaced session.
    const previous = await readStoredValues(txDeps, sameAccount);
    await writeCredentialValues(txDeps, sameAccount, args.credentials, args.preview);
    await tx
      .update(workspaceCredentials)
      .set({ preview: args.preview })
      .where(eq(workspaceCredentials.id, sameAccount.id));
    if (args.plan) await recordLoginPlan(tx, sameAccount.id, args.plan);
    if (previous) await subscriptionAdapter(provider.snapshot)?.endSession(txDeps, previous);
    return true;
  });
}

/**
 * Remove the credential holding exactly `credentials` after its upstream session logged out or
 * expired. Other accounts of the provider are untouched. Returns whether a credential was removed.
 */
export async function unbindOAuthCredential(
  deps: Deps,
  args: { workspaceId: string; provider: string; credentials: Record<string, string> },
): Promise<boolean> {
  return await deps.db.transaction(async (tx) => {
    const txDeps = { db: tx, secrets: deps.secrets };
    const provider = await requireWorkspaceProvider(tx, args.workspaceId, args.provider, {
      lock: true,
    });
    const rows = await providerCredentialRows(tx, args.workspaceId, args.provider);
    const credential = await findCredentialByValues(txDeps, rows, args.credentials);
    if (!credential) return false;
    // The session already ended upstream (logout or expiry): there is nothing to end.
    await removeCredential(txDeps, provider.snapshot, credential, { endSession: false });
    return true;
  });
}
