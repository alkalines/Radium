/**
 * `SECRET_STORE_KEYS` parsing and the process keyring.
 *
 * The parsing rules are ported from `convex-secret-store` 0.2.0 `src/keys-format.ts`
 * (Copyright gaganref, Apache-2.0; modified: messages, imported once into a keyring), so a value
 * that deployed on Convex deploys here unchanged: `version:value,version:value,…`, each version a
 * unique non-negative integer, each value canonical 32-byte standard base64 (44 chars, one `=`,
 * the output of `openssl rand -base64 32`). The highest version wraps new DEKs.
 */

import { SecretStoreError } from "./errors";

/** One versioned key-encryption key. Versions are bound into wrapped DEKs; never renumber one. */
export type KeyEntry = { version: number; value: string };

/** Imported KEKs of the running process. */
export interface SecretKeyring {
  /** The KEK version that wraps new DEKs: the highest configured. */
  readonly activeVersion: number;
  /** Whether `version` is configured. */
  has(version: number): boolean;
  /** The KEK for `version`; throws `SecretStoreError("key_unavailable")` when it is not configured. */
  kek(version: number): CryptoKey;
}

const KEK_BYTE_LENGTH = 32;
const KEK_VALUE_RE = /^[A-Za-z0-9+/]{43}=$/;

function fail(message: string): never {
  throw new SecretStoreError("invalid_keys", `SECRET_STORE_KEYS: ${message}`);
}

function validateKeyValue(value: string, label: string): void {
  if (value.length === 0) fail(`${label} must not be empty`);
  if (!KEK_VALUE_RE.test(value)) {
    if (value.length !== 44) {
      fail(`${label} must be exactly 44 base64 characters for a 32-byte key (got ${value.length})`);
    }
    if (value[43] !== "=") fail(`${label} must end with one '=' padding character`);
    fail(`${label} contains a non-standard-base64 character`);
  }
}

/** Parses and validates a `SECRET_STORE_KEYS` value. Throws `SecretStoreError("invalid_keys")`; never echoes key material. */
export function parseKeyEntries(raw: string): KeyEntry[] {
  if (raw.trim() === "") fail("is empty");

  const seen = new Set<number>();
  return raw.split(",").map((token, index) => {
    const trimmed = token.trim();
    if (trimmed.length === 0) fail(`entry ${index} is empty`);
    const colon = trimmed.indexOf(":");
    if (colon < 0) fail(`entry ${index} must be "version:value"`);

    const versionText = trimmed.slice(0, colon).trim();
    const value = trimmed.slice(colon + 1).trim();
    const version = Number(versionText);
    if (versionText === "" || !Number.isInteger(version) || version < 0) {
      fail(`entry ${index} version "${versionText}" is not a non-negative integer`);
    }
    if (seen.has(version)) fail(`version ${version} is duplicated`);
    seen.add(version);
    validateKeyValue(value, `entry ${index} (version ${version}) value`);
    return { version, value };
  });
}

/**
 * Parses `raw` and imports every KEK as a non-extractable AES-GCM key. Call once per process (the
 * environment does not change at runtime); a malformed value fails startup instead of the first write.
 */
export async function loadSecretKeyring(raw: string): Promise<SecretKeyring> {
  const entries = parseKeyEntries(raw);
  const keys = new Map<number, CryptoKey>();
  for (const { version, value } of entries) {
    // The format regex already implies 32 bytes; checked again because a wrong-length key would fail later.
    const bytes = Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
    if (bytes.byteLength !== KEK_BYTE_LENGTH)
      fail(`version ${version} must decode to ${KEK_BYTE_LENGTH} bytes`);
    keys.set(
      version,
      await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]),
    );
  }

  return {
    activeVersion: Math.max(...keys.keys()),
    has: (version) => keys.has(version),
    kek(version) {
      const key = keys.get(version);
      if (!key) {
        throw new SecretStoreError(
          "key_unavailable",
          `Secret Store key version ${version} is not configured in SECRET_STORE_KEYS; re-add it to read secrets wrapped under it.`,
        );
      }
      return key;
    },
  };
}
