import { beforeAll, describe, expect, test } from "bun:test";
import { createLoggingEnvelope, LOGGING_LIMITS, LOGGING_SOURCES } from "contracts/logging";
import { eq } from "drizzle-orm";

import { logEvents } from "platform/db/schema";
import { createTestContext, createTestUser } from "../test/auth";
import { migrateTestDatabase } from "../test/database";
import { appRouter } from "../trpc/router";

beforeAll(migrateTestDatabase);

async function caller() {
  const user = await createTestUser();
  const ctx = await createTestContext(user.headers);
  return { user, ctx, api: appRouter.createCaller(ctx) };
}

const envelope = (overrides: Parameters<typeof createLoggingEnvelope>[0]) =>
  createLoggingEnvelope({ source: LOGGING_SOURCES.frontend, ...overrides });

describe("logging.ingest", () => {
  test("stores a bounded event for the session user", async () => {
    const { user, ctx, api } = await caller();

    const stored = await api.logging.ingest(
      envelope({
        level: "info",
        event: "app.loaded",
        message: "ready",
        metadata: { runtime: "browser", attempt: 2 },
        correlation: { requestId: "req-1", traceId: "trace-1" },
      }),
    );
    expect(stored).toBe(true);

    const rows = await ctx.db.select().from(logEvents).where(eq(logEvents.actorId, user.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorId: user.id,
      version: 1,
      level: "info",
      event: "app.loaded",
      message: "ready",
      source: "frontend",
      product: "radium",
      requestId: "req-1",
      traceId: "trace-1",
      correlationSessionId: null,
      metadata: { runtime: "browser", attempt: 2 },
    });
  });

  test("ignores an actor smuggled into the input", async () => {
    const { api } = await caller();

    await expect(
      api.logging.ingest({
        ...envelope({ level: "info", event: "app.loaded" }),
        actorId: "someone-else",
      } as never),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  test("returns false for envelopes outside the limits without storing them", async () => {
    const { user, ctx, api } = await caller();

    const oversized = Object.fromEntries(
      Array.from({ length: LOGGING_LIMITS.maxMetadataEntries + 1 }, (_, i) => [`field${i}`, "v"]),
    );
    const results = await Promise.all([
      api.logging.ingest(envelope({ level: "info", event: "app.loaded", metadata: oversized })),
      api.logging.ingest(
        envelope({ level: "info", event: "app.loaded", metadata: { apiKey: "nope" } }),
      ),
      api.logging.ingest(envelope({ level: "info", event: "app.loaded", source: "server" })),
      api.logging.ingest(
        envelope({
          level: "info",
          event: "app.loaded",
          message: "x".repeat(LOGGING_LIMITS.maxMessageLength + 1),
        }),
      ),
    ]);

    expect(results).toEqual([false, false, false, false]);
    const rows = await ctx.db.select().from(logEvents).where(eq(logEvents.actorId, user.id));
    expect(rows).toHaveLength(0);
  });

  test("rejects a structurally invalid envelope", async () => {
    const { api } = await caller();

    await expect(api.logging.ingest({ level: "info" } as never)).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
  });

  test("rate limits per user after the window budget", async () => {
    const { ctx, api } = await caller();
    const other = await caller();
    const event = envelope({ level: "debug", event: "app.tick" });

    for (let i = 0; i < LOGGING_LIMITS.maxEventsPerWindow; i++) {
      expect(await api.logging.ingest(event)).toBe(true);
    }
    await expect(api.logging.ingest(event)).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    expect(await other.api.logging.ingest(event)).toBe(true);
    expect(ctx).toBeDefined();
  });

  test("rejects without a session", async () => {
    const ctx = await createTestContext();

    await expect(
      appRouter.createCaller(ctx).logging.ingest(envelope({ level: "info", event: "app.loaded" })),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });
});
