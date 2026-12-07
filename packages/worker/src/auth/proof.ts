import { importJWK, SignJWT } from "jose";
import {
  WORKER_PROOF_TYPE,
  workerChallengeSchema,
  type WorkerChallengeInput,
} from "contracts/worker/auth";
import { createHttpClient, trpcErrorCode, type WorkerFetch } from "../client.js";
import { WorkerAuthError, WorkerProtocolError } from "../protocol.js";
import type { WorkerState } from "./state.js";

const PROOF_LIFETIME_SECONDS = 60;

/** Optional network and clock seams shared by Worker authentication operations. */
export interface AuthOptions {
  fetchImpl?: WorkerFetch;
  now?: () => number;
  timeoutMs?: number;
}

/** Server-issued, short-lived selector that the Worker proves key possession for. */
export interface WorkerAuthChallenge {
  challengeId: string;
  expiresAt: number;
  audience: string;
}

/**
 * Request a challenge (`worker.auth.challenge`) and check that it is bound to the configured
 * origin. Refusals surface as {@link WorkerAuthError} for the enrollment or token lifecycle to
 * interpret.
 */
export async function requestChallenge(
  state: WorkerState,
  input: WorkerChallengeInput,
  options: AuthOptions,
): Promise<WorkerAuthChallenge> {
  const client = createHttpClient(state.setup.serverUrl, options);
  const parsed = workerChallengeSchema.safeParse(
    await authCall(() => client.worker.auth.challenge.mutate(input)),
  );
  if (
    !parsed.success ||
    parsed.data.challengeId.length < 1 ||
    parsed.data.challengeId.length > 1024 ||
    !Number.isSafeInteger(parsed.data.expiresAt) ||
    parsed.data.audience !== state.setup.serverUrl
  ) {
    throw new WorkerProtocolError("Worker authentication challenge is invalid");
  }
  if (parsed.data.expiresAt <= nowOf(options)) {
    throw new WorkerProtocolError("Worker authentication challenge has expired");
  }
  return parsed.data;
}

/**
 * Answer a challenge with its proof (`worker.auth.complete`); `token` is the setup token, sent
 * only for `enroll`. The caller validates the result (identity or access token).
 */
export function completeChallenge(
  state: WorkerState,
  input: { challengeId: string; proof: string; token?: string },
  options: AuthOptions,
): Promise<unknown> {
  const client = createHttpClient(state.setup.serverUrl, options);
  return authCall(() => client.worker.auth.complete.mutate(input));
}

/**
 * Sign the server's immutable challenge selector with this Worker's key.
 * The proof audience is the server origin and its lifetime is at most sixty seconds;
 * it contains neither the setup credential nor an access token.
 */
export async function signChallenge(
  state: WorkerState,
  challenge: WorkerAuthChallenge,
  options: AuthOptions,
): Promise<string> {
  const issuedAt = Math.floor(nowOf(options) / 1000);
  const expiresAt = Math.min(
    issuedAt + PROOF_LIFETIME_SECONDS,
    Math.floor(challenge.expiresAt / 1000),
  );
  if (expiresAt <= issuedAt) {
    throw new WorkerProtocolError("Worker authentication challenge has expired");
  }

  const key = await importJWK(state.privateKey, "ES256");
  return new SignJWT({ challengeId: challenge.challengeId, aud: challenge.audience })
    .setProtectedHeader({ alg: "ES256", typ: WORKER_PROOF_TYPE })
    .setIssuedAt(issuedAt)
    .setExpirationTime(expiresAt)
    .sign(key);
}

/** Read the injected clock when present, otherwise use the system clock. */
export function nowOf(options: AuthOptions): number {
  return options.now?.() ?? Date.now();
}

/**
 * Run one authentication call, keeping only the tRPC code of a refusal: server messages and
 * transport details never reach the operator's terminal.
 */
async function authCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    const code = trpcErrorCode(error);
    if (code) throw new WorkerAuthError(code);
    throw new WorkerProtocolError("Worker authentication request failed");
  }
}
