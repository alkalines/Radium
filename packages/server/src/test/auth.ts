import { makeSignature } from "better-auth/crypto";

import { createServices, type Services } from "../http/services";
import { createBunPorts } from "platform/ports/bun";
import { type Context, createContext } from "platform/trpc/context";
import { migrateTestDatabase } from "./database";
import { testEnv } from "./services";

let shared: Promise<Services> | undefined;

/**
 * Services over the test database and Valkey (`testEnv`), created once per test process and never
 * closed (the test runner exits with the process). Applies the migrations first.
 */
export function getTestServices(): Promise<Services> {
  shared ??= (async () => {
    await migrateTestDatabase();
    return createServices(testEnv, await createBunPorts(testEnv));
  })();
  return shared;
}

/**
 * Creates a real Better Auth user and session (Postgres row, Valkey copy) without going through
 * a password flow, so suites that only need "a signed-in user" stay fast. `headers` carries the
 * signed session cookie, as a browser would send it.
 */
export async function createTestUser(): Promise<{ id: string; email: string; headers: Headers }> {
  const { auth } = await getTestServices();
  const context = await auth.$context;

  const email = `user-${crypto.randomUUID()}@test.radium`;
  const user = await context.internalAdapter.createUser(
    { email, name: "Test User", emailVerified: false },
    { method: "admin" },
  );
  const session = await context.internalAdapter.createSession(user.id, false);

  const signature = await makeSignature(session.token, context.secret);
  const cookie = `${context.authCookies.sessionToken.name}=${encodeURIComponent(`${session.token}.${signature}`)}`;
  return { id: user.id, email, headers: new Headers({ cookie }) };
}

/**
 * A procedure context over the test services, as an HTTP request with `headers` would get it (no
 * headers: signed out). For `appRouter.createCaller(ctx)` or a domain router's `createCaller`.
 */
export async function createTestContext(headers: Headers = new Headers()): Promise<Context> {
  const request = new Request("http://localhost/api/trpc", { headers });
  return createContext(await getTestServices(), { request, connectionParams: null });
}
