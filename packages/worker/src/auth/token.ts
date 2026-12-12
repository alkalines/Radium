import { workerAccessTokenSchema } from "contracts/worker/auth";
import { WorkerProtocolError } from "../protocol.js";
import type { WorkerState } from "./state.js";
import {
  type AuthOptions,
  completeChallenge,
  nowOf,
  requestChallenge,
  signChallenge,
} from "./proof.js";

/**
 * A cached token is replaced this long before it expires, so no call carries an expiring token.
 * The skew must exceed the server's socket-rotation lead (60 s in the server's worker-socket
 * registry): when the server asks this client to rotate its socket ahead of expiry, the
 * replacement socket's token exchange must mint a fresh token rather than reuse the expiring one.
 */
const TOKEN_REFRESH_SKEW_MS = 120_000;

/** Server access token returned by a machine-authenticated exchange. */
export interface MachineTokenResponse {
  token: string;
  expiresAt: number;
}

/** Access tokens of one saved identity for the control connection (HTTP headers, socket params). */
export interface MachineTokenFetcher {
  /**
   * The cached token until {@link TOKEN_REFRESH_SKEW_MS} before it expires, else a fresh proof
   * exchange; concurrent callers share one exchange. Rejects with the exchange's failure
   * (`WorkerAuthError` for a refusal).
   */
  token(): Promise<string>;

  /** Drop the cached token after the server refused it, so the next call exchanges a new one. */
  invalidate(): void;
}

/** Create the token cache of one enrolled identity. */
export function createMachineTokenFetcher(
  state: WorkerState,
  options: AuthOptions = {},
): MachineTokenFetcher {
  if (!state.identity) throw new WorkerProtocolError("Worker identity is not enrolled");

  let current: MachineTokenResponse | undefined;
  let refresh: Promise<string> | undefined;

  return {
    token() {
      if (current && current.expiresAt > nowOf(options) + TOKEN_REFRESH_SKEW_MS) {
        return Promise.resolve(current.token);
      }
      refresh ??= requestMachineToken(state, options)
        .then((response) => {
          current = response;
          return response.token;
        })
        .finally(() => {
          refresh = undefined;
        });
      return refresh;
    },
    invalidate() {
      current = undefined;
    },
  };
}

/**
 * Exchange a fresh key-possession proof for a server-issued access token (`token` challenge).
 * Failures propagate; callers keep the token in memory and never print it.
 */
export async function requestMachineToken(
  state: WorkerState,
  options: AuthOptions = {},
): Promise<MachineTokenResponse> {
  if (!state.identity) throw new WorkerProtocolError("Worker identity is not enrolled");
  const challenge = await requestChallenge(
    state,
    {
      kind: "token",
      workspaceId: state.identity.workspaceId,
      workerId: state.identity.workerId,
      keyId: state.identity.keyId,
    },
    options,
  );

  const proof = await signChallenge(state, challenge, options);
  const parsed = workerAccessTokenSchema.safeParse(
    await completeChallenge(state, { challengeId: challenge.challengeId, proof }, options),
  );
  if (
    !parsed.success ||
    parsed.data.token.length < 1 ||
    parsed.data.token.length > 16 * 1024 ||
    /\s/.test(parsed.data.token) ||
    !Number.isSafeInteger(parsed.data.expiresAt) ||
    parsed.data.expiresAt <= nowOf(options)
  ) {
    throw new WorkerProtocolError("Worker authentication endpoint returned an invalid token");
  }
  return parsed.data;
}
