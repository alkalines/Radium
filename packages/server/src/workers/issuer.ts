import { TRPCError } from "@trpc/server";
import {
  WORKER_PROOF_TYPE,
  WORKER_TOKEN_TTL_MS,
  type WorkerIdentity,
} from "contracts/worker/auth";
import {
  calculateJwkThumbprint,
  createLocalJWKSet,
  exportJWK,
  importJWK,
  type JWK,
  type JWTVerifyGetKey,
  jwtVerify,
  type KeyObject,
  SignJWT,
} from "jose";

import type { ServerEnv } from "../env";

/*
 * Cryptography of Worker machine authentication. Two independent key pairs:
 * - each Worker's own P-256 key proves its identity over a challenge (`verifyWorkerProof`); the
 *   server stores only the public half;
 * - the server's issuer key (`WORKER_AUTH_PRIVATE_JWK`) signs short-lived access tokens, verified
 *   against `WORKER_AUTH_JWKS`.
 * Nothing here authorizes anything: `identity.ts` admits proofs against current rows, and
 * `workerProcedure` re-reads the Worker on every call.
 */

/** `aud` of access tokens: which service accepts them. */
const TOKEN_AUDIENCE = "radium-worker";

/** Claims of a verified access token; selectors only, re-checked against rows on every call. */
export type WorkerTokenClaims = WorkerIdentity & { expiresAt: number };

/** The configured issuer, loaded once per process. */
export interface WorkerIssuer {
  /** The server origin Workers talk to: proof audience and setup code `serverUrl`. */
  origin: string;
  /** Signs an access token for an admitted identity. */
  issue(identity: WorkerIdentity): Promise<{ token: string; expiresAt: number }>;
  /** Verifies signature, issuer, audience and expiry; `null` for anything invalid. */
  verify(token: string): Promise<WorkerTokenClaims | null>;
}

/** Thrown where Worker authentication is needed but the server has no issuer configured. */
export function workerAuthUnavailable(): never {
  throw new TRPCError({
    code: "PRECONDITION_FAILED",
    message: "Worker authentication is not configured on this server (WORKER_AUTH_PRIVATE_JWK).",
  });
}

function parseJson(raw: string, what: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    // JSON parser diagnostics may echo fragments of the private key.
    throw new Error(`Invalid ${what}`);
  }
}

/**
 * Loads the issuer from `WORKER_AUTH_PRIVATE_JWK` / `WORKER_AUTH_JWKS`, or `null` when both are
 * unset. Fails when the private key is not a P-256 JWK with `kid` whose public half is in the JWKS
 * (matched by `kid` and thumbprint), or the JWKS holds private material, duplicate ids or more than
 * five keys, so a misconfigured server refuses to start instead of issuing tokens nobody verifies.
 */
export async function loadWorkerIssuer(env: ServerEnv): Promise<WorkerIssuer | null> {
  if (env.WORKER_AUTH_PRIVATE_JWK === undefined || env.WORKER_AUTH_JWKS === undefined) return null;

  const privateJwk = parseJson(env.WORKER_AUTH_PRIVATE_JWK, "WORKER_AUTH_PRIVATE_JWK") as JWK;
  const jwks = parseJson(env.WORKER_AUTH_JWKS, "WORKER_AUTH_JWKS") as { keys?: JWK[] };
  const keys = Array.isArray(jwks?.keys) ? jwks.keys : [];
  if (
    keys.length < 1 ||
    keys.length > 5 ||
    keys.some(
      (key) =>
        !key ||
        key.kty !== "EC" ||
        key.crv !== "P-256" ||
        "d" in key ||
        key.alg !== "ES256" ||
        typeof key.kid !== "string" ||
        !key.kid,
    ) ||
    new Set(keys.map((key) => key.kid)).size !== keys.length
  ) {
    throw new Error("Invalid WORKER_AUTH_JWKS");
  }
  if (
    !privateJwk ||
    privateJwk.kty !== "EC" ||
    privateJwk.crv !== "P-256" ||
    !privateJwk.d ||
    typeof privateJwk.kid !== "string" ||
    !privateJwk.kid
  ) {
    throw new Error("Invalid WORKER_AUTH_PRIVATE_JWK");
  }
  const publicJwk = keys.find((key) => key.kid === privateJwk.kid);
  if (
    !publicJwk ||
    (await calculateJwkThumbprint(publicJwk)) !== (await calculateJwkThumbprint(privateJwk))
  ) {
    throw new Error("WORKER_AUTH_PRIVATE_JWK is not in WORKER_AUTH_JWKS");
  }

  const signingKey = (await importJWK(privateJwk, "ES256")) as KeyObject | CryptoKey;
  const kid = privateJwk.kid;
  const verificationKeys: JWTVerifyGetKey = createLocalJWKSet({ keys });
  const origin = new URL(env.SITE_URL).origin;
  const issuer = `${origin}/api/worker`;

  return {
    origin,

    async issue(identity) {
      const now = Math.floor(Date.now() / 1000);
      const exp = now + WORKER_TOKEN_TTL_MS / 1000;
      const token = await new SignJWT({
        kind: "worker",
        workspaceId: identity.workspaceId,
        keyId: identity.keyId,
        identityEpoch: identity.identityEpoch,
      })
        .setProtectedHeader({ alg: "ES256", typ: "JWT", kid })
        .setIssuer(issuer)
        .setAudience(TOKEN_AUDIENCE)
        .setSubject(identity.workerId)
        .setIssuedAt(now)
        .setExpirationTime(exp)
        .sign(signingKey);
      return { token, expiresAt: exp * 1000 };
    },

    async verify(token) {
      if (token.length > 16 * 1024) return null;
      try {
        const { payload } = await jwtVerify(token, verificationKeys, {
          algorithms: ["ES256"],
          issuer,
          audience: TOKEN_AUDIENCE,
          requiredClaims: ["sub", "exp"],
        });
        if (
          payload.kind !== "worker" ||
          typeof payload.sub !== "string" ||
          typeof payload.workspaceId !== "string" ||
          typeof payload.keyId !== "string" ||
          typeof payload.identityEpoch !== "number" ||
          typeof payload.exp !== "number"
        ) {
          return null;
        }
        return {
          workerId: payload.sub,
          workspaceId: payload.workspaceId,
          keyId: payload.keyId,
          identityEpoch: payload.identityEpoch,
          expiresAt: payload.exp * 1000,
        };
      } catch {
        return null;
      }
    },
  };
}

/** A Worker's public key in storage form. */
export type WorkerPublicKey = { material: string; thumbprint: string };

/**
 * Canonicalizes a Worker's P-256 public JWK. Re-exporting normalizes the coordinates, so alternative
 * encodings of one key cannot register as different identities. The thumbprint is a stable digest
 * of public material, not a secret.
 */
export async function normalizeWorkerKey(jwk: {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
}): Promise<WorkerPublicKey> {
  const imported = await importJWK({ kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y }, "ES256");
  const exported = await exportJWK(imported);
  const canonical = { kty: "EC", crv: "P-256", x: exported.x!, y: exported.y! };
  return {
    material: JSON.stringify(canonical),
    thumbprint: await calculateJwkThumbprint(canonical),
  };
}

/** SHA-256 hex of the exact setup-token text; only this digest is stored. */
export async function tokenDigest(token: string): Promise<string | null> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** A setup token: 32 random bytes, base64url. */
export function randomToken(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

/**
 * Whether `proof` is the Worker's ES256 JWT over this challenge: signed by the key in `material`,
 * typed {@link WORKER_PROOF_TYPE}, for `audience`, naming `challengeId`, at most 60 s long and
 * fresh. Does not consume the challenge; admission does.
 */
export async function verifyWorkerProof(
  proof: string,
  challengeId: string,
  material: string,
  audience: string,
): Promise<boolean> {
  try {
    const key = await importJWK(JSON.parse(material) as JWK, "ES256");
    const { payload } = await jwtVerify(proof, key, {
      algorithms: ["ES256"],
      typ: WORKER_PROOF_TYPE,
      audience,
      requiredClaims: ["iat", "exp", "challengeId"],
      maxTokenAge: "60s",
      clockTolerance: 5,
    });
    const now = Math.floor(Date.now() / 1000);
    return (
      payload.challengeId === challengeId &&
      typeof payload.iat === "number" &&
      typeof payload.exp === "number" &&
      payload.iat <= now + 5 &&
      payload.exp > payload.iat &&
      payload.exp - payload.iat <= 60
    );
  } catch {
    return false;
  }
}
