import type { TelemetryBlobKind } from "contracts/telemetry/telemetry";

const encoder = new TextEncoder();
const hashKeys = new Map<string, Promise<CryptoKey>>();

/**
 * Workspace-isolated telemetry fingerprints: HMAC-SHA-256 under a key derived (HKDF, salt = the
 * workspace id, info `radium/v1/telemetry-hash`) from the deployment's `BETTER_AUTH_SECRET`.
 * Equal content in two workspaces never shares a fingerprint, and fingerprints are not guessable
 * without the deployment secret. Rotating the secret starts new fingerprints: requests captured
 * before and after no longer deduplicate or share hash-derived lineage.
 */
export class TelemetryHasher {
  private readonly key: Promise<CryptoKey>;

  constructor(
    secret: string,
    readonly workspace: string,
  ) {
    let key = hashKeys.get(workspace);
    if (!key) {
      key = crypto.subtle
        .importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"])
        .then((root) =>
          crypto.subtle.deriveKey(
            {
              name: "HKDF",
              hash: "SHA-256",
              salt: encoder.encode(workspace),
              info: encoder.encode("radium/v1/telemetry-hash"),
            },
            root,
            { name: "HMAC", hash: "SHA-256", length: 256 },
            false,
            ["sign"],
          ),
        );
      // Bounded: a process serves a bounded set of workspaces, but never let the cache grow freely.
      if (hashKeys.size >= 1000) hashKeys.clear();
      hashKeys.set(workspace, key);
    }
    this.key = key;
  }

  private async hash(domain: string, value: string): Promise<string> {
    const digest = await crypto.subtle.sign(
      "HMAC",
      await this.key,
      encoder.encode(`${domain}\u0000${value}`),
    );
    return Buffer.from(digest).toString("hex");
  }

  /**
   * Fingerprint of canonical JSON content of one blob kind. The kind keeps, for example, an
   * empty params object distinct from empty headers.
   */
  blob(kind: TelemetryBlobKind, canonical: string): Promise<string> {
    return this.hash("blob", `${kind}\u0000${canonical}`);
  }

  /**
   * Fingerprint of a conversation position: the message blob at the end of the chain identified
   * by `parent`. Equal hashes mean the same message sequence from the root, so a shared prefix
   * across requests (or branches) resolves to the same nodes.
   */
  node(parent: string | undefined, message: string): Promise<string> {
    return this.hash("node", `${parent ?? ""}\u0000${message}`);
  }
}
