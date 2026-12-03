/**
 * Prints a fresh Worker access-token issuer key pair as `.env` lines:
 * `bun run --cwd packages/server worker:issuer >> .env`. The private JWK signs tokens; the JWKS
 * verifies them. To rotate, generate a new pair and keep the old public key in `WORKER_AUTH_JWKS`
 * until tokens it signed have expired (5 minutes).
 */
import { exportJWK, generateKeyPair } from "jose";

const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
const kid = crypto.randomUUID();
const privateJwk = { ...(await exportJWK(privateKey)), kid, alg: "ES256" };
const publicJwk = { ...(await exportJWK(publicKey)), kid, alg: "ES256" };

console.log(`WORKER_AUTH_PRIVATE_JWK='${JSON.stringify(privateJwk)}'`);
console.log(`WORKER_AUTH_JWKS='${JSON.stringify({ keys: [publicJwk] })}'`);
