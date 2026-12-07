import type { inferRouterOutputs } from "@trpc/server";
import type { JWK } from "jose";
import {
  WORKER_REENROLLMENT_PREFIX,
  WORKER_SETUP_PREFIX,
  type WorkerEnrollmentBundle,
} from "contracts/worker/auth";
import type { AppRouter } from "server/trpc";

const PAIRING_PREFIX = "radium-worker-pair-v1.";
/** Setup codes of the Convex backend; their enrollments no longer exist. */
const PREVIOUS_SETUP_PREFIXES = ["radium-worker-v1.", "radium-worker-v2."];
const FINGERPRINT_PATTERN = /^[0-9a-f]{4}( [0-9a-f]{4}){7}$/;
const MAX_SETUP_BYTES = 16 * 1024;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

/** Public half of the P-256 key used to identify a Worker. */
export type PublicP256Jwk = JWK & {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
};

/** Private signing key; keep it in the credential store and out of logs/state files. */
export type PrivateP256Jwk = PublicP256Jwk & { d: string };

/**
 * The workspace owner named by a setup or pairing code. The Worker pins it: only rosters signed by
 * this key are trusted. `signingPublicKey` is unpadded base64url of the Ed25519 key.
 */
export interface WorkerOwnerPin {
  userId: string;
  keyId: string;
  fingerprint: string;
  signingPublicKey: string;
}

/** Pairing material shared only by the owner's browser and this Worker; never persisted. */
export interface WorkerPairing {
  pairingId: string;
  /** 32-byte pairing secret; MACs the Worker's published keys. */
  secret: Uint8Array;
  owner: WorkerOwnerPin;
}

/**
 * Validated contents of a short-lived, one-time setup code: the server's enrollment bundle plus the
 * pairing the owner's browser added (every enrollment pairs, since only keyed workspaces enroll).
 * A v4 code instead re-enrolls the Worker it names: `workerId` pins the identity the completed
 * enrollment must return, and setup discards (never migrates) stale local state it finds, after
 * first recovering a same-server pending enrollment whose key the server may already have stamped.
 */
export type WorkerSetup = WorkerEnrollmentBundle & { pairing: WorkerPairing } & (
    | { kind: "enroll" }
    | { kind: "reenroll"; workerId: string }
  );

/** Persistable setup metadata, deliberately excluding the one-time token and pairing secret. */
export type StoredWorkerSetup = Omit<WorkerEnrollmentBundle, "token">;

/** A pairing code for an already enrolled Worker (`radium-worker pair`). */
export interface WorkerPairingCode {
  workspaceId: string;
  workerId: string;
  expiresAt: number;
  pairing: WorkerPairing;
}

/** Outputs of the Worker's machine API (`worker.*`) as packages/server declares them. */
export type WorkerApiOutputs = inferRouterOutputs<AppRouter>["worker"];

/** The server's view of this Worker (`worker.current`). */
export type WorkerMetadata = WorkerApiOutputs["current"];

/** Sanitized protocol or validation failure safe to surface without response bodies. */
export class WorkerProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkerProtocolError";
  }
}

const AUTH_ERROR_MESSAGES: Record<string, string> = {
  UNAUTHORIZED: "The server denied Worker authentication",
  PRECONDITION_FAILED: "The server has no Worker issuer configured",
  TOO_MANY_REQUESTS: "Worker authentication is rate limited; retry later",
};

/**
 * A machine-authentication call the server refused. Keeps only the tRPC error code: `UNAUTHORIZED`
 * covers every refusal (revoked or unknown Worker, expired challenge, unknown enrollment).
 */
export class WorkerAuthError extends WorkerProtocolError {
  constructor(readonly code: string) {
    super(AUTH_ERROR_MESSAGES[code] ?? `Worker authentication failed (${code})`);
    this.name = "WorkerAuthError";
  }
}

/**
 * Validate a `radium-worker-v3.` setup code or a `radium-worker-v4.` re-enrollment code without
 * echoing it: base64url JSON with exactly `{version: 3, serverUrl, enrollmentId, token,
 * expiresAt, pairingId, secret, owner: {userId, keyId, fingerprint, signingPublicKey}}`, plus
 * `{kind: "reenroll", workerId}` at version 4 for a re-enrollment. Rejects malformed, expired,
 * oversized or non-origin values, and codes of the previous (Convex) backend with guidance to
 * create a new one.
 */
export function parseSetupCode(input: string, now = Date.now()): WorkerSetup {
  const code = input.trim();
  const reenroll = code.startsWith(WORKER_REENROLLMENT_PREFIX);
  if (!reenroll && !code.startsWith(WORKER_SETUP_PREFIX)) {
    if (PREVIOUS_SETUP_PREFIXES.some((prefix) => code.startsWith(prefix))) {
      throw new WorkerProtocolError(
        "This setup code is for the previous Radium backend; create a new setup code on the Workers page",
      );
    }
    throw new WorkerProtocolError("Setup code has an unsupported format");
  }
  const prefix = reenroll ? WORKER_REENROLLMENT_PREFIX : WORKER_SETUP_PREFIX;
  const value = decodeCodeJson(code.slice(prefix.length), "Setup code");
  if (!hasSetupShape(value, reenroll)) {
    throw new WorkerProtocolError("Setup code has invalid data");
  }

  const bundle = parseSetupBundle(value, now);
  if (!reenroll) return { ...bundle, kind: "enroll" };

  const workerId = value.workerId;
  if (!isSelector(workerId)) {
    throw new WorkerProtocolError("Setup code has an invalid Worker selector");
  }
  return { ...bundle, kind: "reenroll", workerId };
}

/** The exact keys and field types of a decoded setup code, v3 or v4 (see {@link parseSetupCode}). */
function hasSetupShape(value: Record<string, unknown>, reenroll: boolean): boolean {
  const bundleKeys = [
    "version",
    "serverUrl",
    "enrollmentId",
    "token",
    "expiresAt",
    "pairingId",
    "secret",
    "owner",
  ];
  return (
    hasExactKeys(value, reenroll ? [...bundleKeys, "kind", "workerId"] : bundleKeys) &&
    value.version === (reenroll ? 4 : 3) &&
    (!reenroll || value.kind === "reenroll") &&
    typeof value.serverUrl === "string" &&
    typeof value.enrollmentId === "string" &&
    typeof value.token === "string" &&
    typeof value.expiresAt === "number"
  );
}

/** The bundle and pairing of a shape-checked setup code, with selector, expiry and token checks. */
function parseSetupBundle(
  value: Record<string, unknown>,
  now: number,
): WorkerEnrollmentBundle & { pairing: WorkerPairing } {
  const enrollmentId = value.enrollmentId;
  if (!isSelector(enrollmentId)) {
    throw new WorkerProtocolError("Setup code has an invalid enrollment selector");
  }
  const expiresAt = value.expiresAt;
  if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt <= now) {
    throw new WorkerProtocolError("Setup code has expired");
  }
  const token = value.token;
  if (typeof token !== "string") {
    throw new WorkerProtocolError("Setup code has invalid data");
  }
  const tokenBytes = decodeBase64Url(token, "Setup code has an invalid enrollment credential");
  if (tokenBytes.byteLength !== 32) {
    throw new WorkerProtocolError("Setup code has an invalid enrollment credential");
  }
  const serverUrl = value.serverUrl;
  if (typeof serverUrl !== "string") {
    throw new WorkerProtocolError("Setup code has invalid data");
  }

  return {
    serverUrl: validateOrigin(serverUrl, "serverUrl"),
    enrollmentId,
    token,
    expiresAt,
    pairing: parsePairing(value, "Setup code"),
  };
}

/**
 * Validate a `radium-worker-pair-v1.` code made by the owner's browser for an enrolled Worker:
 * `{version: 1, workspaceId, workerId, pairingId, secret, owner: {userId, keyId, fingerprint,
 * signingPublicKey}, expiresAt}` with exactly these keys. The caller must still check that the
 * code names this Worker and workspace.
 */
export function parsePairingCode(input: string, now = Date.now()): WorkerPairingCode {
  const code = input.trim();
  if (!code.startsWith(PAIRING_PREFIX)) {
    throw new WorkerProtocolError("Pairing code has an unsupported format");
  }
  const value = decodeCodeJson(code.slice(PAIRING_PREFIX.length), "Pairing code");
  if (
    !hasExactKeys(value, [
      "version",
      "workspaceId",
      "workerId",
      "pairingId",
      "secret",
      "owner",
      "expiresAt",
    ]) ||
    value.version !== 1 ||
    !isSelector(value.workspaceId) ||
    !isSelector(value.workerId) ||
    typeof value.expiresAt !== "number"
  ) {
    throw new WorkerProtocolError("Pairing code has invalid data");
  }
  if (!Number.isSafeInteger(value.expiresAt) || value.expiresAt <= now) {
    throw new WorkerProtocolError("Pairing code has expired");
  }
  return {
    workspaceId: value.workspaceId,
    workerId: value.workerId,
    expiresAt: value.expiresAt,
    pairing: parsePairing(value, "Pairing code"),
  };
}

/** Remove the one-time token and pairing secret before setup metadata is persisted. */
export function storedSetup(setup: WorkerSetup): StoredWorkerSetup {
  return {
    serverUrl: setup.serverUrl,
    enrollmentId: setup.enrollmentId,
    expiresAt: setup.expiresAt,
  };
}

/** Validate an owner pin (also used for persisted state). */
export function validateOwnerPin(value: unknown, errorMessage: string): WorkerOwnerPin {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ["userId", "keyId", "fingerprint", "signingPublicKey"]) ||
    !isSelector(value.userId) ||
    typeof value.keyId !== "string" ||
    typeof value.fingerprint !== "string" ||
    !FINGERPRINT_PATTERN.test(value.fingerprint) ||
    typeof value.signingPublicKey !== "string" ||
    decodeBase64Url(value.keyId, errorMessage).byteLength !== 16 ||
    decodeBase64Url(value.signingPublicKey, errorMessage).byteLength !== 32
  ) {
    throw new WorkerProtocolError(errorMessage);
  }
  return {
    userId: value.userId,
    keyId: value.keyId,
    fingerprint: value.fingerprint,
    signingPublicKey: value.signingPublicKey,
  };
}

function parsePairing(value: Record<string, unknown>, label: string): WorkerPairing {
  const message = `${label} has invalid pairing data`;
  if (typeof value.pairingId !== "string" || typeof value.secret !== "string") {
    throw new WorkerProtocolError(message);
  }
  if (decodeBase64Url(value.pairingId, message).byteLength !== 16) {
    throw new WorkerProtocolError(message);
  }
  const secret = decodeBase64Url(value.secret, message);
  if (secret.byteLength !== 32) throw new WorkerProtocolError(message);
  return {
    pairingId: value.pairingId,
    secret: new Uint8Array(secret),
    owner: validateOwnerPin(value.owner, message),
  };
}

function decodeCodeJson(encoded: string, label: string): Record<string, unknown> {
  if (!encoded || encoded.length > MAX_SETUP_BYTES || !BASE64URL_PATTERN.test(encoded)) {
    throw new WorkerProtocolError(`${label} has an unsupported format`);
  }
  const bytes = decodeBase64Url(encoded, `${label} has an unsupported format`);
  if (bytes.byteLength > MAX_SETUP_BYTES) {
    throw new WorkerProtocolError(`${label} is too large`);
  }
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new WorkerProtocolError(`${label} has invalid data`);
  }
  if (!isRecord(value)) throw new WorkerProtocolError(`${label} has invalid data`);
  return value;
}

function hasExactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => key in value);
}

/** Opaque server identifier: 1–1024 characters without control characters. */
function isSelector(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 1024 &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

/** Validate and normalize an HTTP(S) origin: no credentials, path, query or fragment. */
export function validateOrigin(input: string, field = "URL"): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new WorkerProtocolError(`${field} must be an HTTP(S) origin`);
  }

  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new WorkerProtocolError(`${field} must be an HTTP(S) origin`);
  }
  if (
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    (url.href !== `${url.origin}/` && url.href !== url.origin)
  ) {
    throw new WorkerProtocolError(
      `${field} must be an origin without credentials, path, query, or fragment`,
    );
  }
  return url.origin;
}

/**
 * Print a one-line warning when `origin` is plain HTTP to a host other than this machine: setup
 * tokens, proofs and access tokens then cross the network unencrypted.
 */
export function warnIfInsecureOrigin(origin: string): void {
  const url = new URL(origin);
  if (url.protocol !== "http:") return;
  const host = url.hostname.toLowerCase();
  const loopback =
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "[::1]" ||
    /^127(\.\d{1,3}){3}$/.test(host);
  if (loopback) return;
  console.warn(
    `Warning: ${origin} uses plain HTTP; Worker credentials and commands cross the network unencrypted. Use HTTPS outside a trusted network.`,
  );
}

function decodeBase64Url(encoded: string, errorMessage: string): Uint8Array {
  try {
    if (!BASE64URL_PATTERN.test(encoded)) throw new Error();
    const bytes = Buffer.from(encoded, "base64url");
    // Buffer decoding is permissive; accept only the canonical encoding we were given.
    if (bytes.toString("base64url") !== encoded) throw new Error();
    return bytes;
  } catch {
    throw new WorkerProtocolError(errorMessage);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
