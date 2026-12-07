import { workerIdentitySchema, type WorkerIdentity } from "contracts/worker/auth";
import {
  type WorkerSetup,
  WorkerAuthError,
  WorkerProtocolError,
  parseSetupCode,
  warnIfInsecureOrigin,
} from "../protocol.js";
import {
  assertSetupMatches,
  createPendingState,
  forgetWorkerState,
  readWorkerState,
  saveWorkerIdentity,
  type WorkerState,
} from "./state.js";
import {
  type AuthOptions,
  completeChallenge,
  nowOf,
  requestChallenge,
  signChallenge,
} from "./proof.js";
import { pairWorker } from "../e2ee/pairing.js";

/** The server has no enrollment receipt for a locally pending identity. */
export class EnrollmentNotFoundError extends Error {
  constructor() {
    super("The pending Worker enrollment was not found");
    this.name = "EnrollmentNotFoundError";
  }
}

/**
 * Enroll from a protected setup code, attempting key-bound recovery before creation, then pair the
 * new identity: E2EE keys are generated, published and saved. A failed pairing leaves an enrolled,
 * unpaired Worker that `pair` completes with a pairing code.
 *
 * A re-enrollment (v4) code instead discards stale local state first — previous-backend,
 * identity-bearing, credential-missing, or for another server — through the same removal `forget`
 * uses, then enrolls a fresh key. The exception is a pending state for this server whose credential
 * hydrates intact: its key may be the only one that can recover a rotation the server committed
 * but whose response was lost, so recovery with that state runs before any discard, and only a
 * not-found recovery discards it. The completed identity must name the Worker the code pins. A v3
 * code keeps refusing to touch existing state exactly as before.
 */
export async function setupWorker(
  stateDirectory: string,
  setupCode: string,
  options: AuthOptions = {},
): Promise<WorkerIdentity> {
  const setup = parseSetupCode(setupCode, nowOf(options));
  warnIfInsecureOrigin(setup.serverUrl);
  const recovered =
    setup.kind === "reenroll" ? await recoverExistingPending(stateDirectory, setup, options) : null;
  if (setup.kind === "reenroll" && !recovered) {
    await forgetWorkerState(stateDirectory);
  }

  let state: WorkerState;
  let identity: WorkerIdentity;
  if (recovered) {
    state = recovered.state;
    identity = recovered.identity;
  } else {
    state = await getOrCreatePendingState(stateDirectory, setup);
    if (state.identity) {
      throw new WorkerProtocolError(
        "This Worker already has an identity; refusing to overwrite it",
      );
    }
    try {
      identity = await recoverIdentity(state, options);
    } catch (error) {
      if (!(error instanceof EnrollmentNotFoundError)) throw error;
      identity = await enrollIdentity(state, setup, options);
    }
  }
  if (setup.kind === "reenroll" && identity.workerId !== setup.workerId) {
    throw new WorkerProtocolError(
      "The server enrolled a different Worker than this re-enrollment code names; refusing to save it",
    );
  }
  const enrolled = await saveWorkerIdentity(stateDirectory, state, identity);
  await pairWorker(stateDirectory, enrolled, setup.pairing, options);
  return identity;
}

/**
 * Recover an existing same-server pending state for a re-enrollment code, without discarding it.
 * Returns null when there is no recoverable pending state — no state, an identity-bearing state, a
 * state for another server, an unreadable state (previous-backend or credential-missing, which the
 * caller's `forget` removes, surfacing corruption it cannot), or a server with no receipt for the
 * pending key. Any other recovery failure propagates so the pending key is kept for a retry. Unlike
 * {@link recoverPendingIdentity}, a not-found result stays distinguishable for that discard decision.
 */
async function recoverExistingPending(
  stateDirectory: string,
  setup: WorkerSetup,
  options: AuthOptions,
): Promise<{ state: WorkerState; identity: WorkerIdentity } | null> {
  let existing: WorkerState | null;
  try {
    existing = await readWorkerState(stateDirectory);
  } catch {
    return null;
  }
  if (!existing || existing.identity || existing.setup.serverUrl !== setup.serverUrl) {
    return null;
  }
  try {
    return { state: existing, identity: await recoverIdentity(existing, options) };
  } catch (error) {
    if (error instanceof EnrollmentNotFoundError) return null;
    throw error;
  }
}

/** Recover a pending enrollment after restart without retaining the one-time setup token. */
export async function recoverPendingIdentity(
  stateDirectory: string,
  state: WorkerState,
  options: AuthOptions = {},
): Promise<WorkerState> {
  if (state.identity) return state;
  try {
    const identity = await recoverIdentity(state, options);
    return await saveWorkerIdentity(stateDirectory, state, identity);
  } catch (error) {
    if (error instanceof EnrollmentNotFoundError) {
      throw new WorkerProtocolError(
        "Pending enrollment was not completed; provide its setup code again",
      );
    }
    throw error;
  }
}

async function getOrCreatePendingState(
  stateDirectory: string,
  setup: WorkerSetup,
): Promise<WorkerState> {
  const existing = await readWorkerState(stateDirectory);
  if (existing) {
    assertSetupMatches(existing, setup);
    return existing;
  }

  try {
    return await createPendingState(stateDirectory, setup);
  } catch (error) {
    const raced = await readWorkerState(stateDirectory);
    if (raced) {
      assertSetupMatches(raced, setup);
      return raced;
    }
    throw error;
  }
}

async function enrollIdentity(
  state: WorkerState,
  setup: WorkerSetup,
  options: AuthOptions,
): Promise<WorkerIdentity> {
  const challenge = await requestChallenge(
    state,
    {
      kind: "enroll",
      enrollmentId: setup.enrollmentId,
      requestId: state.requestId,
      publicKey: state.publicKey,
    },
    options,
  );
  const proof = await signChallenge(state, challenge, options);
  return validateIdentity(
    await completeChallenge(
      state,
      { challengeId: challenge.challengeId, proof, token: setup.token },
      options,
    ),
  );
}

async function recoverIdentity(state: WorkerState, options: AuthOptions): Promise<WorkerIdentity> {
  try {
    const challenge = await requestChallenge(
      state,
      {
        kind: "recover",
        enrollmentId: state.setup.enrollmentId,
        requestId: state.requestId,
        publicKey: state.publicKey,
      },
      options,
    );
    const proof = await signChallenge(state, challenge, options);
    return validateIdentity(
      await completeChallenge(state, { challengeId: challenge.challengeId, proof }, options),
    );
  } catch (error) {
    // The server collapses every recovery refusal, an unknown enrollment included, to UNAUTHORIZED.
    if (error instanceof WorkerAuthError && error.code === "UNAUTHORIZED") {
      throw new EnrollmentNotFoundError();
    }
    throw error;
  }
}

function validateIdentity(value: unknown): WorkerIdentity {
  const parsed = workerIdentitySchema.safeParse(value);
  if (
    !parsed.success ||
    !parsed.data.workerId ||
    !parsed.data.keyId ||
    !parsed.data.workspaceId ||
    !Number.isSafeInteger(parsed.data.identityEpoch)
  ) {
    throw new WorkerProtocolError("Worker authentication endpoint returned an invalid identity");
  }
  return parsed.data;
}
