import {
  createAccountKeys,
  fingerprint,
  type IdentityKeys,
  identitySelfSignature,
  toBase64Url,
} from "radium-crypto";
import type { ServerClient } from "@/lib/trpc";
import type { PublicIdentity } from "./trust-store";

/** A test account's private keys and the public identity the server would publish for it. */
export type Account = {
  amk: Uint8Array;
  identity: IdentityKeys;
  public: PublicIdentity;
  selfSignature: Uint8Array;
};

export async function account(userId: string): Promise<Account> {
  const keys = await createAccountKeys();
  const identity: PublicIdentity = {
    userId,
    keyId: toBase64Url(keys.identity.keyId),
    suite: keys.identity.suite,
    encryptionPublicKey: keys.identity.encryption.publicKey,
    signingPublicKey: keys.identity.signing.publicKey,
    fingerprint: await fingerprint({
      encryptionPublicKey: keys.identity.encryption.publicKey,
      signingPublicKey: keys.identity.signing.publicKey,
    }),
  };
  return { ...keys, public: identity, selfSignature: await identitySelfSignature(keys.identity) };
}

/** One procedure call a fake server received: `path` is dotted (`e2ee.chatKeys`). */
export type ServerCall = { path: string; kind: "query" | "mutate"; input: unknown };

/**
 * A `ServerClient` stand-in for crypto tests: every `client.<router>.<procedure>.query(input)` or
 * `.mutate(input)` resolves to `handle({ path, kind, input })`.
 */
export function fakeServerClient(handle: (call: ServerCall) => unknown): ServerClient {
  const at = (path: string[]): unknown =>
    new Proxy(() => {}, {
      get: (_, key) => {
        // Not a thenable: `await` on a router node must not call into the proxy.
        if (typeof key === "symbol" || key === "then") return undefined;
        if (key === "query" || key === "mutate") {
          return async (input: unknown) => handle({ path: path.join("."), kind: key, input });
        }
        return at([...path, key]);
      },
    });
  return at([]) as ServerClient;
}
