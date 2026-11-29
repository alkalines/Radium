/**
 * Why a Secret Store operation failed. Same codes as `convex-secret-store` so ported callers keep
 * their recovery messages:
 * - `invalid_keys`: `SECRET_STORE_KEYS` is malformed (startup).
 * - `invalid_argument` / `value_too_large`: caller bug.
 * - `key_unavailable`: the secret's KEK version is not configured (fails closed).
 * - `decryption_failed`: the envelope does not authenticate (tampered, relocated, or KEK material
 *   replaced under the same version).
 */
export type SecretStoreErrorCode =
  | "invalid_keys"
  | "invalid_argument"
  | "value_too_large"
  | "key_unavailable"
  | "decryption_failed";

/** Thrown by the Secret Store. Messages name namespaces, names and versions, never values or keys. */
export class SecretStoreError extends Error {
  override readonly name = "SecretStoreError";

  constructor(
    readonly code: SecretStoreErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}
