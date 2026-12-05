import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { z } from "zod";

import { createBunPorts } from "../ports/bun";
import type { Ports } from "../ports/types";
import { testEnv, uniqueKey } from "../testkit/services";
import { publicProcedure, router } from "../trpc/init";
import { RATE_LIMITS, takeRateLimit } from "./limits";
import { rateLimit } from "./middleware";

let ports: Ports;

beforeAll(async () => {
  ports = await createBunPorts(testEnv);
});

afterAll(async () => {
  await ports.close();
});

/** Moves a bucket's stored timestamp into the past, standing in for elapsed time. */
async function ageBucket(key: string, byMs: number) {
  const redisKey = `rl:passwordAttempt:${key}`;
  const at = Number(await ports.kv.command("HGET", [redisKey, "at"]));
  await ports.kv.command("HSET", [redisKey, "at", String(at - byMs)]);
}

describe("fixed window", () => {
  const { rate, periodMs } = RATE_LIMITS.workerSetup;

  test("allows `rate` takes, then rejects with the remaining window", async () => {
    const key = uniqueKey("window");
    for (let i = 0; i < rate; i++) {
      expect(await takeRateLimit(ports.kv, "workerSetup", key)).toEqual({ ok: true });
    }
    const result = await takeRateLimit(ports.kv, "workerSetup", key);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.retryAfterMs).toBeGreaterThan(0);
      expect(result.retryAfterMs).toBeLessThanOrEqual(periodMs);
    }
  });

  test("resets when the window closes", async () => {
    const key = uniqueKey("reset");
    for (let i = 0; i < rate; i++) await takeRateLimit(ports.kv, "workerSetup", key);
    expect((await takeRateLimit(ports.kv, "workerSetup", key)).ok).toBe(false);

    // Shorten the window instead of waiting a minute; Valkey's real expiry clock cannot be faked.
    await ports.kv.expire(`rl:workerSetup:${key}`, 50);
    await Bun.sleep(80);
    expect(await takeRateLimit(ports.kv, "workerSetup", key)).toEqual({ ok: true });
  });

  test("keys are independent", async () => {
    const a = uniqueKey("a");
    const b = uniqueKey("b");
    for (let i = 0; i < rate; i++) await takeRateLimit(ports.kv, "workerSetup", a);
    expect((await takeRateLimit(ports.kv, "workerSetup", a)).ok).toBe(false);
    expect(await takeRateLimit(ports.kv, "workerSetup", b)).toEqual({ ok: true });
  });

  test("keys carry a TTL so idle keys expire", async () => {
    const key = uniqueKey("ttl");
    await takeRateLimit(ports.kv, "workerSetup", key);
    const ttl = Number(await ports.kv.command("PTTL", [`rl:workerSetup:${key}`]));
    expect(ttl).toBeGreaterThan(0);
  });

  test("parallel takes never exceed the budget", async () => {
    const key = uniqueKey("parallel");
    const results = await Promise.all(
      Array.from({ length: rate * 3 }, () => takeRateLimit(ports.kv, "workerSetup", key)),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(rate);
  });
});

describe("token bucket", () => {
  const { capacity, rate, periodMs } = RATE_LIMITS.passwordAttempt;
  const perToken = periodMs / rate;

  test("allows `capacity` takes, then rejects with the time to one token", async () => {
    const key = uniqueKey("bucket");
    for (let i = 0; i < capacity; i++) {
      expect(await takeRateLimit(ports.kv, "passwordAttempt", key)).toEqual({ ok: true });
    }
    const result = await takeRateLimit(ports.kv, "passwordAttempt", key);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.retryAfterMs).toBeGreaterThan(perToken * 0.9);
      expect(result.retryAfterMs).toBeLessThanOrEqual(perToken);
    }
  });

  test("refills over time", async () => {
    const key = uniqueKey("refill");
    for (let i = 0; i < capacity; i++) await takeRateLimit(ports.kv, "passwordAttempt", key);
    expect((await takeRateLimit(ports.kv, "passwordAttempt", key)).ok).toBe(false);

    await ageBucket(key, 2 * perToken);

    expect(await takeRateLimit(ports.kv, "passwordAttempt", key)).toEqual({ ok: true });
    expect(await takeRateLimit(ports.kv, "passwordAttempt", key)).toEqual({ ok: true });
    expect((await takeRateLimit(ports.kv, "passwordAttempt", key)).ok).toBe(false);
  });

  test("never refills beyond capacity", async () => {
    const key = uniqueKey("cap");
    await takeRateLimit(ports.kv, "passwordAttempt", key);
    await ageBucket(key, 10 * periodMs);

    const results = await Promise.all(
      Array.from({ length: capacity + 10 }, () => takeRateLimit(ports.kv, "passwordAttempt", key)),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(capacity);
  });

  test("keys are independent and carry a TTL", async () => {
    const a = uniqueKey("a");
    const b = uniqueKey("b");
    for (let i = 0; i < capacity; i++) await takeRateLimit(ports.kv, "passwordAttempt", a);
    expect((await takeRateLimit(ports.kv, "passwordAttempt", a)).ok).toBe(false);
    expect(await takeRateLimit(ports.kv, "passwordAttempt", b)).toEqual({ ok: true });
    const ttl = Number(await ports.kv.command("PTTL", [`rl:passwordAttempt:${b}`]));
    expect(ttl).toBeGreaterThan(0);
  });

  test("parallel takes never exceed the budget", async () => {
    const key = uniqueKey("parallel");
    const results = await Promise.all(
      Array.from({ length: capacity * 2 }, () => takeRateLimit(ports.kv, "passwordAttempt", key)),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(capacity);
  });
});

describe("rateLimit middleware", () => {
  const limited = publicProcedure
    .input(z.object({ account: z.string() }))
    .use(rateLimit("workerSetup", ({ input }: { input: { account: string } }) => input.account))
    .query(() => "ok");

  test("rejects over the limit with TOO_MANY_REQUESTS and no key echo", async () => {
    const account = uniqueKey("mw");
    const call = router({ limited }).createCaller({ kv: ports.kv } as never);
    for (let i = 0; i < RATE_LIMITS.workerSetup.rate; i++) {
      expect(await call.limited({ account })).toBe("ok");
    }
    const error = await call.limited({ account }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "TOO_MANY_REQUESTS" });
    expect((error as Error).message).toMatch(/Retry in \d+s/);
    expect((error as Error).message).not.toContain(account);
    // A different key is unaffected.
    expect(await call.limited({ account: uniqueKey("other") })).toBe("ok");
  });
});
