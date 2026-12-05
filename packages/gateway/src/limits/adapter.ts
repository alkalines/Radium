import type { LimitObservation } from "contracts/limits/meters";

import type { GatewayConfig, GatewayNotify } from "../deps";
import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import type { SecretStore } from "platform/secrets/store";

/**
 * Services a usage poll may need (the ChatGPT session store reads Secret Store and Valkey).
 * `config` carries the subscription secret/site values the ChatGPT adapter polls with;
 * `notify` delivers limit events recorded from poll outcomes.
 */
export type LimitPollDeps = {
  db: Database;
  kv: Kv;
  secrets: SecretStore;
  config: GatewayConfig;
  notify?: GatewayNotify;
};

/** Credential material a poll needs; read from Secret Store inside the server only. */
export type LimitPollTarget = {
  /** Provider environment variable names, in order; the first non-empty value is the API key. */
  env: string[];
  values: Record<string, string>;
  /** Adapter-declared extra key (OpenRouter management key), when the owner set one. */
  limitKey?: string;
};

/** Result of a successful poll. */
export type LimitPollResult = LimitObservation & {
  /** Stored meter IDs to keep although this poll did not report them (a failed sub-request). */
  retain?: string[];
  /** A sub-request failed without failing the poll (e.g. a rejected management key). */
  partialError?: { message: string; status?: number };
  /** Upstream says the credential itself has expired. */
  expired?: boolean;
};

/** A failed poll; `status` drives credential-expired events (401/403) and backoff. */
export class LimitPollError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "LimitPollError";
  }
}

/**
 * Provider-specific usage-limit signals. Parsers are pure; `poll` may read the network. Providers
 * without an adapter get only metered budgets.
 */
export type LimitAdapter = {
  id: string;
  /** Meters from any upstream response's headers. */
  parseHeaders?(headers: Headers, now: number): LimitObservation | undefined;
  /** Exhausted meters from a failed response's body. */
  parseError?(status: number, body: string, now: number): LimitObservation | undefined;
  poll?(deps: LimitPollDeps, target: LimitPollTarget, now: number): Promise<LimitPollResult>;
  /** Interval between scheduled polls. */
  pollIntervalMs: number;
  /** An optional second key the owner may store for limit reads only. */
  limitKey?: { label: string; description: string };
};

/** Parse a JSON body, or `undefined`. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
