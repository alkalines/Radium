import { betterAuth } from "better-auth/minimal";

import type { Bus } from "../ports/bus";
import type { Kv } from "../ports/kv";
import type { Database } from "../ports/types";
import { createAuthOptions } from "./auth";

/*
 * Static Better Auth instance for schema generation only (`bun run auth:schema`, which writes
 * `src/db/schema/auth.ts`); nothing else may import this file. The CLI reads the options' models
 * and plugin fields and never touches the database, Valkey or the secrets, so placeholders stand
 * in for them. The OPAQUE setup below is not a valid setup: anything that somehow used this
 * instance would fail closed with `INVALID_SERVER_SETUP`.
 */
export const auth = betterAuth(
  createAuthOptions({
    env: {
      SITE_URL: "http://localhost:3000",
      BETTER_AUTH_SECRET: "schema-generation-only-not-a-secret-0000",
      OPAQUE_SERVER_SETUP: "schema-only: not a server setup",
    },
    db: {} as Database,
    kv: {} as Kv,
    bus: {} as Bus,
  }),
);
