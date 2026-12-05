/**
 * Envelope encryption, ported from `convex-secret-store` 0.2.0 `src/component/crypto.ts`
 * (Copyright gaganref, Apache-2.0; modified: keyring lookup, typed errors, radium-crypto base64url).
 * The format is persisted, so every detail below must stay byte-compatible (invariant 2):
 *
 * - value: AES-256-GCM (12-byte IV, 128-bit tag) under a fresh 32-byte DEK,
 *   AAD = UTF-8 `JSON.stringify(["value", namespace, name])`;
 * - DEK: AES-256-GCM under KEK `keyVersion`, AAD = `JSON.stringify(["dek", namespace, name, keyVersion])`;
 * - every byte field is stored as unpadded base64url.
 *
 * The AAD binds ciphertext to its row: moving an envelope to another namespace/name or relabelling
 * its key version fails authentication.
 */

import { fromBase64Url, toBase64Url } from "radium-crypto";

import { SecretStoreError } from "./errors";
import type { SecretKeyring } from "./keys";

/** The persisted envelope columns of one secret. */
export type SecretEnvelope = {
  encryptedValue: string;
  iv: string;
  wrappedDek: string;
  dekIv: string;
  keyVersion: number;
};

/** Where an envelope lives; both parts are authenticated. */
export type SecretLocation = { namespace: string; name: string };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function valueAad({ namespace, name }: SecretLocation) {
  return encoder.encode(JSON.stringify(["value", namespace, name]));
}

function dekAad({ namespace, name }: SecretLocation, keyVersion: number) {
  return encoder.encode(JSON.stringify(["dek", namespace, name, keyVersion]));
}

function randomBytes(length: number) {
  return crypto.getRandomValues(new Uint8Array(length));
}

async function seal(
  key: CryptoKey,
  iv: Uint8Array<ArrayBuffer>,
  plaintext: Uint8Array<ArrayBuffer>,
  aad: Uint8Array<ArrayBuffer>,
) {
  return new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, key, plaintext),
  );
}

// radium-crypto decodes into a fresh ArrayBuffer-backed array; WebCrypto's typings require saying so.
async function open(key: CryptoKey, iv: string, ciphertext: string, aad: Uint8Array<ArrayBuffer>) {
  const ivBytes = fromBase64Url(iv) as Uint8Array<ArrayBuffer>;
  const ciphertextBytes = fromBase64Url(ciphertext) as Uint8Array<ArrayBuffer>;
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: ivBytes, additionalData: aad },
      key,
      ciphertextBytes,
    ),
  );
}

function importDek(dek: Uint8Array<ArrayBuffer>, usage: "encrypt" | "decrypt") {
  return crypto.subtle.importKey("raw", dek, "AES-GCM", false, [usage]);
}

function decryptionFailed(location: SecretLocation, cause: unknown): SecretStoreError {
  return new SecretStoreError(
    "decryption_failed",
    `Secret "${location.name}" in "${location.namespace}" failed to decrypt.`,
    { cause },
  );
}

/** Encrypts `value` for `location` under a fresh DEK wrapped by the keyring's active KEK. */
export async function encryptSecret(
  keyring: SecretKeyring,
  location: SecretLocation,
  value: string,
): Promise<SecretEnvelope> {
  const keyVersion = keyring.activeVersion;
  const dek = randomBytes(32);
  const iv = randomBytes(12);
  const dekIv = randomBytes(12);

  const encryptedValue = await seal(
    await importDek(dek, "encrypt"),
    iv,
    encoder.encode(value),
    valueAad(location),
  );
  const wrappedDek = await seal(keyring.kek(keyVersion), dekIv, dek, dekAad(location, keyVersion));

  return {
    encryptedValue: toBase64Url(encryptedValue),
    iv: toBase64Url(iv),
    wrappedDek: toBase64Url(wrappedDek),
    dekIv: toBase64Url(dekIv),
    keyVersion,
  };
}

/** Unwraps the DEK of `envelope`. Throws `key_unavailable` or `decryption_failed`. */
async function unwrapDek(
  keyring: SecretKeyring,
  location: SecretLocation,
  envelope: SecretEnvelope,
) {
  const kek = keyring.kek(envelope.keyVersion);
  try {
    return await open(
      kek,
      envelope.dekIv,
      envelope.wrappedDek,
      dekAad(location, envelope.keyVersion),
    );
  } catch (error) {
    throw decryptionFailed(location, error);
  }
}

/**
 * Decrypts the envelope stored at `location`. Fails closed: throws `key_unavailable` when its KEK
 * version is not configured and `decryption_failed` when any layer does not authenticate.
 */
export async function decryptSecret(
  keyring: SecretKeyring,
  location: SecretLocation,
  envelope: SecretEnvelope,
): Promise<string> {
  const dek = await unwrapDek(keyring, location, envelope);
  try {
    return decoder.decode(
      await open(
        await importDek(dek, "decrypt"),
        envelope.iv,
        envelope.encryptedValue,
        valueAad(location),
      ),
    );
  } catch (error) {
    throw decryptionFailed(location, error);
  }
}

/**
 * Re-wraps the envelope's DEK under the keyring's active KEK with a fresh IV. The encrypted value
 * and its IV are untouched. Throws like {@link decryptSecret}.
 */
export async function rewrapSecretDek(
  keyring: SecretKeyring,
  location: SecretLocation,
  envelope: SecretEnvelope,
): Promise<Pick<SecretEnvelope, "wrappedDek" | "dekIv" | "keyVersion">> {
  const dek = await unwrapDek(keyring, location, envelope);
  const keyVersion = keyring.activeVersion;
  const dekIv = randomBytes(12);
  const wrappedDek = await seal(keyring.kek(keyVersion), dekIv, dek, dekAad(location, keyVersion));
  return { wrappedDek: toBase64Url(wrappedDek), dekIv: toBase64Url(dekIv), keyVersion };
}
