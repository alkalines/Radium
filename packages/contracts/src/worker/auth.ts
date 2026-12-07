import { z } from "zod";

/*
 * Worker machine authentication shared by the server (`src/workers/`) and the Worker
 * (`packages/worker/src/auth/`). docs/deprecated/Worker/Machine_Authentication.md describes the flow:
 *
 * 1. `worker.auth.challenge` stores a one-use statement (60 s) for the Worker to sign: `enroll`
 *    binds a new public key to a setup code's enrollment and a stable retry request ID; `recover`
 *    proves possession of the key a completed enrollment registered; `token` asks for an access
 *    token for an enrolled identity.
 * 2. `worker.auth.complete` verifies the Worker's ES256 proof JWT over the challenge and answers
 *    with the identity (`enroll`, `recover`) or a short-lived access token (`token`).
 * 3. Machine procedures take that token as `Authorization: Bearer` over HTTP, or in the WebSocket
 *    `connectionParams.token`, and re-check revocation on every call.
 */

/** `typ` of a Worker-signed challenge proof; distinguishes it from server-issued access tokens. */
export const WORKER_PROOF_TYPE = "radium-worker-proof+jwt";

/** A proof must be admitted before its stored challenge expires. */
export const WORKER_CHALLENGE_TTL_MS = 60_000;

/** Access tokens are bearer credentials, valid for five minutes before refresh. */
export const WORKER_TOKEN_TTL_MS = 5 * 60_000;

/** A setup code can start a new enrollment for ten minutes. */
export const WORKER_ENROLLMENT_TTL_MS = 10 * 60_000;

/** WebSocket close code of a Worker socket whose token expired or whose identity was revoked. */
export const WORKER_SOCKET_CLOSE_CODE = 4401;

const selector = z.string().min(1).max(256);

/** A Worker's public P-256 key as a JWK; the server canonicalizes it before storing. */
const publicJwkSchema = z.object({
  kty: z.literal("EC"),
  crv: z.literal("P-256"),
  x: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  y: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

export const workerChallengeInputSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("enroll"),
    enrollmentId: selector,
    requestId: z.string().min(1).max(128),
    publicKey: publicJwkSchema,
  }),
  z.object({
    kind: z.literal("recover"),
    enrollmentId: selector,
    requestId: z.string().min(1).max(128),
    publicKey: publicJwkSchema,
  }),
  z.object({
    kind: z.literal("token"),
    workspaceId: selector,
    workerId: selector,
    keyId: selector,
  }),
]);

export type WorkerChallengeInput = z.infer<typeof workerChallengeInputSchema>;

/** The challenge to sign; `audience` is the server origin the proof must name. */
export const workerChallengeSchema = z.object({
  challengeId: z.string(),
  expiresAt: z.number(),
  audience: z.string(),
});

export const workerCompleteInputSchema = z.object({
  challengeId: selector,
  proof: z.string().min(1).max(4096),
  /** The setup code's enrollment token; only for `enroll` challenges. */
  token: z.string().max(128).optional(),
});

/** A Worker identity bound to its key, workspace and revocation epoch. */
export const workerIdentitySchema = z.object({
  workerId: z.string(),
  keyId: z.string(),
  workspaceId: z.string(),
  identityEpoch: z.number().int().positive(),
});

export type WorkerIdentity = z.infer<typeof workerIdentitySchema>;

export const workerAccessTokenSchema = z.object({ token: z.string(), expiresAt: z.number() });

/** Prefix of a setup code the owner's browser builds for a new Worker. */
export const WORKER_SETUP_PREFIX = "radium-worker-v3.";

/**
 * Prefix of a re-enrollment code the owner's browser builds for an existing Worker
 * (`workers.createReenrollment`). It encodes `{ version: 4, kind: "reenroll", workerId, ...bundle,
 * pairingId, secret, owner }` as base64url JSON after this prefix, where `workerId` pins the
 * Worker the fresh key must enroll as; the server bundle is the same one a v3 code carries.
 */
export const WORKER_REENROLLMENT_PREFIX = "radium-worker-v4.";

/**
 * The server half of a setup code (`workers.createEnrollment`, or `workers.createReenrollment`
 * for a v4 code). The browser adds the pairing secret, which the server never sees, and encodes
 * `{ version: 3, ...bundle, pairingId, secret, owner }` as base64url JSON after
 * {@link WORKER_SETUP_PREFIX}. `serverUrl` is the one origin the Worker talks to (`/api/trpc`,
 * `/api/ws`).
 */
export const workerEnrollmentBundleSchema = z.object({
  serverUrl: z.string(),
  enrollmentId: z.string(),
  token: z.string(),
  expiresAt: z.number(),
});

export type WorkerEnrollmentBundle = z.infer<typeof workerEnrollmentBundleSchema>;
