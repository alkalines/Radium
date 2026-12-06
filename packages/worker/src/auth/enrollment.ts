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
 * A re-enrollment (v4) code instead discards whatever local state exists first — previous-backend,
 * identity-bearing, or credential-missing — through the same removal `forget` uses, then enrolls
 * a fresh key; the completed identity must name the Worker the code pins. A v3 code keeps refusing
 * to touch existing state exactly as before.
 */
export async function setupWorker(
  stateDirectory: string,
  setupCode: string,
  options: AuthOptions = {},
): Promise<WorkerIdentity> {
  const setup = parseSetupCode(setupCode, nowOf(options));
  warnIfInsecureOrigin(setup.serverUrl);
  if (setup.kind === "reenroll") {
    await forgetWorkerState(stateDirectory);
  }
  const state = await getOrCreatePendingState(stateDirectory, setup);
  if (state.identity) {
    throw new WorkerProtocolError("This Worker already has an identity; refusing to overwrite it");
  }

  let identity: WorkerIdentity;
  try {
    identity = await recoverIdentity(state, options);
  } catch (error) {
    if (!(error instanceof EnrollmentNotFoundError)) throw error;
    identity = await enrollIdentity(state, setup, options);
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
