import { LOGGING_LIMITS } from "contracts/logging";

import { defineScript, type Kv } from "../ports/kv";

/**
 * Named rate limits, ported from the Convex `@convex-dev/rate-limiter` configurations.
 *
 * - `token bucket`: starts full at `capacity`, refills `rate` tokens per `periodMs` continuously.
 * - `fixed window`: at most `rate` takes per window; the window opens at the first take of an idle
 *   key and closes `periodMs` later (no sharding or jitter: one Valkey key is already atomic).
 *
 * Rejected takes consume nothing, so a locked-out caller does not extend its own lockout.
 */
export const RATE_LIMITS = {
  /** Password attempts per account. */
  passwordAttempt: { kind: "token bucket", rate: 30, periodMs: 60 * 60_000, capacity: 30 },
  /** Device recovery offers per account. */
  offerDeviceRecovery: { kind: "fixed window", rate: 10, periodMs: 15 * 60_000 },
  /** Device recovery takes per account. */
  takeDeviceRecovery: { kind: "fixed window", rate: 60, periodMs: 60_000 },
  /** Worker setup calls per worker. */
  workerSetup: { kind: "fixed window", rate: 10, periodMs: 60_000 },
  /** Worker challenge calls per worker. */
  workerChallenge: { kind: "fixed window", rate: 120, periodMs: 60_000 },
  /** Machine-metrics reports per Worker: a small burst, then one per 10 s sustained. */
  workerMachineMetrics: { kind: "token bucket", rate: 6, periodMs: 60_000, capacity: 6 },
  /** Rich UI image-proxy fetches per user: a page of images at once, then two per second. */
  openUiImage: { kind: "token bucket", rate: 120, periodMs: 60_000, capacity: 120 },
  /** Dashboard queries and mutations per viewer: each opens an MCP connection for the workspace. */
  dashboardRun: { kind: "token bucket", rate: 120, periodMs: 60_000, capacity: 120 },
  /** Log envelopes per user. */
  logIngest: {
    kind: "fixed window",
    rate: LOGGING_LIMITS.maxEventsPerWindow,
    periodMs: LOGGING_LIMITS.rateLimitWindowMs,
  },
} as const satisfies Record<string, RateLimitConfig>;

type RateLimitConfig =
  | { kind: "token bucket"; rate: number; periodMs: number; capacity: number }
  | { kind: "fixed window"; rate: number; periodMs: number };

export type RateLimitName = keyof typeof RATE_LIMITS;

export type RateLimitResult = { ok: true } | { ok: false; retryAfterMs: number };

/**
 * Valkey's own `TIME` is the only clock, so app processes with skewed clocks cannot grant extra
 * tokens. State is a hash `{ tokens, at }` (ms); it expires exactly when the bucket would be full,
 * at which point a missing key is equivalent to a full one.
 * ARGV: rate, periodMs, capacity. Returns `{ allowed, retryAfterMs }`.
 */
const takeBucket = defineScript(`
  local rate = tonumber(ARGV[1])
  local period = tonumber(ARGV[2])
  local capacity = tonumber(ARGV[3])
  local t = redis.call("TIME")
  local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

  local state = redis.call("HMGET", KEYS[1], "tokens", "at")
  local tokens = capacity
  if state[1] then
    tokens = math.min(capacity, tonumber(state[1]) + math.max(0, now - tonumber(state[2])) * rate / period)
  end

  local allowed = 0
  local retry = 0
  if tokens >= 1 then
    tokens = tokens - 1
    allowed = 1
  else
    retry = math.ceil((1 - tokens) * period / rate)
  end

  redis.call("HSET", KEYS[1], "tokens", string.format("%.9f", tokens), "at", now)
  redis.call("PEXPIRE", KEYS[1], math.max(1, math.ceil((capacity - tokens) * period / rate)))
  return {allowed, retry}
`);

/**
 * The counter's TTL is the window, so Valkey closes it; no clock is read at all.
 * ARGV: rate, periodMs. Returns `{ allowed, retryAfterMs }`.
 */
const takeWindow = defineScript(`
  local count = tonumber(redis.call("GET", KEYS[1]) or "0")
  if count >= tonumber(ARGV[1]) then
    return {0, math.max(1, redis.call("PTTL", KEYS[1]))}
  end
  if redis.call("INCR", KEYS[1]) == 1 then
    redis.call("PEXPIRE", KEYS[1], tonumber(ARGV[2]))
  end
  return {1, 0}
`);

/** Takes one unit from the limit `name` for `key` (an account, worker or source id), atomically. */
export async function takeRateLimit(
  kv: Kv,
  name: RateLimitName,
  key: string,
): Promise<RateLimitResult> {
  const config: RateLimitConfig = RATE_LIMITS[name];
  const redisKey = `rl:${name}:${key}`;
  const reply =
    config.kind === "token bucket"
      ? await kv.eval(
          takeBucket,
          [redisKey],
          [String(config.rate), String(config.periodMs), String(config.capacity)],
        )
      : await kv.eval(takeWindow, [redisKey], [String(config.rate), String(config.periodMs)]);

  const [allowed, retryAfterMs] = reply as [number, number];
  return allowed === 1 ? { ok: true } : { ok: false, retryAfterMs };
}
