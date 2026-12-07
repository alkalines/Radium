import { readEnv, type ServerEnv } from "../env";

/**
 * Real Postgres and Valkey from `docker-compose-dev.yml` (CI uses service containers with the same
 * defaults). Tests never mock persistence. The database is separate from development data; Valkey
 * is shared, so tests use {@link uniqueKey} for every key and channel.
 *
 * The secrets below are test-only values: the OPAQUE setup and the Secret Store key protect
 * nothing outside `radium_test`.
 */
export const testEnv: ServerEnv = readEnv({
  DATABASE_URL:
    process.env.TEST_DATABASE_URL ?? "postgres://radium:radium@localhost:5432/radium_test",
  VALKEY_URL: process.env.TEST_VALKEY_URL ?? "redis://localhost:6379",
  SITE_URL: "http://localhost:3000",
  BETTER_AUTH_SECRET: "test-only-better-auth-secret-0123456789abcdef",
  OPAQUE_SERVER_SETUP:
    "abqzsZ3od0CjwhJR8vgYFNYwco2LyxsHqMiAsbvuIntB6uTdd_dg2zeqxx7k_bny4c9JFFhPYEi8ScpeGimO2tQgcByI5PSwNt5fjyJZviXCDDm6QmyhtJcGG9HZ9zIGeH1Gxa9Fhe8ysG1gyhxt2viZSThuwPTusJC7c1kvplc",
  AUTH_PROXY_SECRET: "test-only-proxy-secret",
  SECRET_STORE_KEYS: "1:rQetn765ZItStHX4hGoP05q6Kt7LtbFY7aQIx+krV6w=",
  WORKER_AUTH_PRIVATE_JWK:
    '{"crv":"P-256","d":"vPnnH4tYyxl7MuLbAPw9glrKHmJ6lnNKKiGGRX4laMM","kty":"EC","x":"qnqTBQIwqz6DRZlhqP0Au32gfMwZAIJE5RcunvtBXcE","y":"oo68YZqGIy3gWNCQU1PwX38LReI0bJfRBF-xJYzxeWg","kid":"test","alg":"ES256"}',
  WORKER_AUTH_JWKS:
    '{"keys":[{"crv":"P-256","kty":"EC","x":"qnqTBQIwqz6DRZlhqP0Au32gfMwZAIJE5RcunvtBXcE","y":"oo68YZqGIy3gWNCQU1PwX38LReI0bJfRBF-xJYzxeWg","kid":"test","alg":"ES256"}]}',
  BLOBS_DRIVER: "fs",
  BLOBS_DIR: process.env.TEST_BLOBS_DIR ?? `${process.env.TMPDIR ?? "/tmp"}/radium-test-blobs`,
});

export function uniqueKey(name: string): string {
  return `test:${crypto.randomUUID()}:${name}`;
}
