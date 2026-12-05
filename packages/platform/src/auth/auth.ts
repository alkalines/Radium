import { opaque, type OpaqueHooks } from "@alkalines/better-auth-opaque";
import type { SecondaryStorage } from "@better-auth/core/db";
import type { BetterAuthPlugin } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { betterAuth, type BetterAuthOptions } from "better-auth/minimal";

import { newId } from "../db/id";
import * as schema from "../db/schema/auth";
import type { ServerEnv } from "../env";
import { SESSION_ENDED_CHANNEL } from "../live/sockets";
import type { Bus } from "../ports/bus";
import { defineScript, type Kv } from "../ports/kv";
import type { Database } from "../ports/types";
import { takeRateLimit } from "../rate-limit/limits";
import { CLIENT_IP_HEADER } from "./ingress";
import { authDatabase, shareAuthTransactions } from "./transaction";

/** Password reset links stay valid for one hour. */
const PASSWORD_RESET_TTL_SECONDS = 3600;

/** Valkey key prefix of everything Better Auth stores there (sessions, rate-limit counters). */
const SECONDARY_STORAGE_PREFIX = "auth:";

/**
 * User id the OPAQUE sign-in challenge looks up accounts for when the email is unknown, so known
 * and unknown emails run the same query. Ids are `text`, so any string is valid SQL; this one can
 * never belong to a user: new users get `newId()` (a UUIDv7, whose timestamp is never the Unix
 * epoch) and imported users keep their Convex ids (not UUIDs). Fixed rather than the plugin's
 * default (a freshly generated id per request) so it cannot depend on how ids are generated.
 */
const ABSENT_USER_ID = "00000000-0000-7000-8000-000000000000";

/** `INCR` that sets the TTL (seconds) only when it created the key, as Better Auth requires. */
const incrementWithTtl = defineScript(`
local count = redis.call("INCR", KEYS[1])
if count == 1 then redis.call("EXPIRE", KEYS[1], ARGV[1]) end
return count
`);

/**
 * Better Auth's `secondaryStorage` over the Valkey port. TTLs are in seconds; `0` or absent stores
 * without expiry.
 */
function valkeySecondaryStorage(kv: Kv): SecondaryStorage {
  return {
    get: (key) => kv.get(SECONDARY_STORAGE_PREFIX + key),
    getAndDelete: (key) => kv.command("GETDEL", [SECONDARY_STORAGE_PREFIX + key]),
    async set(key, value, ttl) {
      const ttlMs = ttl ? ttl * 1000 : undefined;
      await kv.set(SECONDARY_STORAGE_PREFIX + key, value, { ttlMs });
    },
    async delete(key) {
      await kv.delete(SECONDARY_STORAGE_PREFIX + key);
    },
    async increment(key, ttl) {
      const count = await kv.eval(
        incrementWithTtl,
        [SECONDARY_STORAGE_PREFIX + key],
        [String(ttl)],
      );
      return Number(count);
    },
  };
}

export interface AuthDependencies {
  env: Pick<ServerEnv, "SITE_URL" | "BETTER_AUTH_SECRET" | "OPAQUE_SERVER_SETUP">;
  db: Database;
  kv: Kv;
  /** Announces ended sessions so every process closes their sockets (`src/live/sockets.ts`). */
  bus: Bus;
  /**
   * OPAQUE payload hooks (key-bundle storage per credential version), owned by the E2EE
   * domain and injected by the host composition root. Without them the plugin validates and
   * commits payloads only; the host always wires the E2EE hooks.
   */
  opaqueHooks?: OpaqueHooks;
  /**
   * Creates the new account's personal workspace during OPAQUE sign-up, in the sign-up
   * transaction (`db` is the transaction-aware handle from {@link authDatabase}). Owned by
   * the workspaces domain and injected by the host; absent means sign-up creates no workspace.
   */
  provisionPersonalWorkspace?: (db: Database, userId: string) => Promise<void>;
}

/**
 * Schema-only plugin: a unique index on `account (provider_id, account_id)`. Better Auth looks
 * accounts up by that pair (`findAccountByKey`; the OPAQUE plugin finds credentials by it on every
 * password change and reset) but declares no index for it. It belongs in the options rather than
 * in `src/db/schema/auth.ts` because that file is generated.
 */
const accountKeyIndex = {
  id: "radium-account-key-index",
  schema: {
    account: {
      fields: {},
      indexes: [
        {
          fields: ["providerId", "accountId"],
          unique: true,
          name: "account_provider_id_account_id_key",
        },
      ],
    },
  },
} satisfies BetterAuthPlugin;

/**
 * Better Auth options of the server (ported from the Convex `createAuthOptions`, minus the
 * `convex()` JWT plugin: browsers use first-party cookie sessions).
 *
 * - Persistence: Drizzle over Postgres (`src/db/schema/auth.ts`, generated) with real
 *   transactions; the OPAQUE hooks join them (`./transaction.ts`). Sessions are written to
 *   Postgres (the system of record) and mirrored to Valkey (`secondaryStorage`, prefix `auth:`).
 *   Session reads try Valkey first; a session missing there (eviction, flush, restart without
 *   persistence) is read from Postgres instead of signing the user out. Better Auth does not
 *   re-populate Valkey on that fallback, so such reads keep hitting Postgres until the session is
 *   refreshed or recreated. Deleting or revoking goes through Better Auth, which removes both copies.
 * - Passwords go through OPAQUE; every registration carries an account key bundle, stored by
 *   the host-injected `opaqueHooks` (the E2EE domain's hooks). Classic email/password stays
 *   enabled only so accounts created before encryption can sign in and migrate (attach);
 *   `disableSignUp` closes classic sign-up, and the plugin's own `disableSignUp: false` keeps
 *   OPAQUE sign-up open.
 * - Rate limits: Better Auth's per-address limits are stored in Valkey, keyed by
 *   {@link CLIENT_IP_HEADER}, which only the ingress sets (`./ingress.ts`); OPAQUE password
 *   attempts also take from a per-account budget (`passwordAttempt`).
 * - OPAQUE sign-up also creates the account's personal workspace (the host-injected
 *   `provisionPersonalWorkspace`) in its transaction.
 * - Reset links put the token in the URL fragment so it never reaches server logs or `Referer`.
 * - Ended sessions (sign-out, revocation, password reset, user deletion, expiry cleanup) are
 *   announced on the bus after their delete commits, so sockets opened with them close at once
 *   instead of serving subscriptions that started while the session was valid.
 *
 * The OPAQUE plugin throws without a server setup, so a misconfigured server fails at start.
 */
export function createAuthOptions({
  env,
  db,
  kv,
  bus,
  opaqueHooks = {},
  provisionPersonalWorkspace,
}: AuthDependencies) {
  return {
    baseURL: env.SITE_URL,
    secret: env.BETTER_AUTH_SECRET,
    database: drizzleAdapter(shareAuthTransactions(db), {
      provider: "pg",
      schema,
      transaction: true,
    }),
    secondaryStorage: valkeySecondaryStorage(kv),
    session: {
      storeSessionInDatabase: true,
    },
    databaseHooks: {
      session: {
        delete: {
          // Runs after the deleting transaction commits, once per deleted row, on every path
          // (`deleteSession`, `deleteSessions`, `deleteUserSessions`). A failed publish must not
          // fail the sign-out itself; the socket's next session check still refuses calls.
          async after(session) {
            try {
              await bus.publish(SESSION_ENDED_CHANNEL, session.id);
            } catch (error) {
              console.error("[auth] could not announce an ended session", error);
            }
          },
        },
      },
    },
    // Reset tokens and the plugin's revocation markers must survive a Valkey flush or eviction:
    // a lost marker alone would revive links that `revokePrevious` invalidated.
    verification: {
      storeInDatabase: true,
    },
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: false,
      disableSignUp: true,
    },
    rateLimit: {
      enabled: true,
      storage: "secondary-storage",
    },
    advanced: {
      database: {
        generateId: () => newId(),
      },
      ipAddress: {
        ipAddressHeaders: [CLIENT_IP_HEADER],
      },
    },
    plugins: [
      opaque({
        serverSetup: env.OPAQUE_SERVER_SETUP,
        keyStretching: "rfc-recommended",
        disableSignUp: false,
        absentUserId: ABSENT_USER_ID,
        hooks: {
          ...opaqueHooks,
          // Every account starts with one personal workspace, created in the sign-up transaction
          // (the user row is not committed yet, so it must be the same connection) and rolled back
          // with a failed sign-up. A future directory sign-in (OIDC, LDAP) that places users in
          // company workspaces should skip this.
          commitPayload: async (input, endpoint) => {
            await opaqueHooks.commitPayload?.(input, endpoint);
            if (input.flow === "sign-up") {
              await provisionPersonalWorkspace?.(authDatabase(db), input.userId);
            }
          },
        },
        accountRateLimit: async ({ key }) => {
          const taken = await takeRateLimit(kv, "passwordAttempt", key);
          return taken.ok;
        },
        // Lets the sign-in form route accounts created before encryption to "Set up encryption"
        // (`CLASSIC_CREDENTIAL`, plugin 0.2.1+). Sign-up already reveals existing emails, so this
        // adds only the classic-versus-encrypted bit; the web client refuses the classic path for
        // accounts the device has used with OPAQUE (`apps/web/src/lib/auth/opaque-account.ts`).
        // Turn off once no classic `credential` rows remain.
        signIn: { revealClassicCredential: true },
        // Migration always proves the classic password; a fresh session alone could be a stolen
        // cookie (plugin assessment N2).
        attach: { requireCurrentPassword: true },
        passwordReset: {
          url: (token) => `${env.SITE_URL}/auth/reset-password#token=${token}`,
          expiresIn: PASSWORD_RESET_TTL_SECONDS,
        },
      }),
      accountKeyIndex,
    ],
  } satisfies BetterAuthOptions;
}

/** The server's Better Auth instance. Created once per process (`src/http/services.ts`). */
export function createAuth(dependencies: AuthDependencies) {
  return betterAuth(createAuthOptions(dependencies));
}

export type Auth = ReturnType<typeof createAuth>;
