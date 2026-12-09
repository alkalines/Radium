/** Fixed error codes surfaced past the adapter boundary; never free-text engine errors. */
export type LocalAiErrorCode =
  | "LOCAL_AI_UNSIGNED"
  | "LOCAL_AI_FORBIDDEN"
  | "LOCAL_AI_EXPIRED"
  | "LOCAL_AI_REPLAYED"
  | "LOCAL_AI_FAILED"
  | "LOCAL_AI_ENGINE_UNAVAILABLE"
  | "LOCAL_AI_UNSUPPORTED"
  | "LOCAL_AI_VARIANT_MISSING"
  | "LOCAL_AI_DOWNLOAD_FAILED"
  | "LOCAL_AI_DISK_FULL"
  | "LOCAL_AI_GATED"
  | "LOCAL_AI_SUDO_REQUIRED";

/** An engine failure carrying only its fixed code, so reports can never leak engine free text. */
export class LocalAiError extends Error {
  readonly code: LocalAiErrorCode;

  constructor(code: LocalAiErrorCode) {
    super(code);
    this.code = code;
    this.name = "LocalAiError";
  }
}

/** The fixed code for an unknown thrown value: our own codes pass through, everything else is generic. */
export function localAiErrorCode(error: unknown): LocalAiErrorCode {
  return error instanceof LocalAiError ? error.code : "LOCAL_AI_FAILED";
}
