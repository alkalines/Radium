/** Fixed error codes surfaced past the adapter boundary. */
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

/** Most lines an engine-output excerpt may carry; mirrored by the wire schema in contracts. */
export const LOCAL_AI_ERROR_DETAIL_MAX_LINES = 48;
/** Longest characters one excerpt line may carry; mirrored by the wire schema in contracts. */
export const LOCAL_AI_ERROR_DETAIL_MAX_LINE_CHARS = 512;

// ANSI escape sequences (colour/formatting) carry no meaning as plain text and only litter the excerpt.
// oxlint-disable-next-line eslint/no-control-regex -- Matching ESC itself is the point: strip ANSI sequences.
const ANSI_SEQUENCE = /\u001b(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
// Remaining C0/C1 controls (other than tab) and DEL are stripped; lines are split on \n or \r\n first.
// oxlint-disable-next-line eslint/no-control-regex -- Matching control ranges to strip them is intentional.
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
// Credential-shaped tokens engines sometimes echo (download URLs, auth headers): value goes, key stays.
const SECRET_PATTERNS: RegExp[] = [
  /hf_[A-Za-z0-9]{10,}/g,
  /Bearer\s+\S+/gi,
  /\b(password|passwd|secret|token|api[_-]?key)\s*[:=]\s*\S+/gi,
];

/** Redact one line's credential-shaped tokens; the assignment key (when present) is kept readable. */
function redactLine(line: string): string {
  let redacted = line;
  for (const pattern of SECRET_PATTERNS) {
    redacted = redacted.replace(pattern, (match) =>
      match.toLowerCase().startsWith("bearer") || match.startsWith("hf_")
        ? "[redacted]"
        : `${match.split(/[:=]/)[0] ?? ""}=[redacted]`,
    );
  }
  return redacted;
}

/**
 * Bound raw engine output into the excerpt shape every channel carries: ANSI and control
 * characters stripped, secrets redacted, empty lines dropped, each line truncated, and only
 * the last {@link LOCAL_AI_ERROR_DETAIL_MAX_LINES} lines kept (engines explain themselves
 * last). Capture sites pass only engine-printed text — never constructed argv, environment
 * values, or stdin.
 */
export function boundedErrorDetail(lines: Iterable<string>): string[] {
  const bounded: string[] = [];
  for (const raw of lines) {
    const cleaned = redactLine(
      raw.replace(ANSI_SEQUENCE, "").replace(CONTROL_CHARACTERS, ""),
    ).trimEnd();
    if (cleaned.trim() === "") continue;
    bounded.push(
      cleaned.length > LOCAL_AI_ERROR_DETAIL_MAX_LINE_CHARS
        ? cleaned.slice(0, LOCAL_AI_ERROR_DETAIL_MAX_LINE_CHARS)
        : cleaned,
    );
  }
  return bounded.length > LOCAL_AI_ERROR_DETAIL_MAX_LINES
    ? bounded.slice(bounded.length - LOCAL_AI_ERROR_DETAIL_MAX_LINES)
    : bounded;
}

/** Bound one multi-line engine output (process stdout/stderr, an HTTP error body) into an excerpt. */
export function errorDetailFromText(text: string): string[] {
  return boundedErrorDetail(text.split(/\r?\n/));
}

/**
 * An engine failure carrying its fixed code and, when the engine explained itself, a bounded
 * excerpt of its own output. The message stays the code so existing code-only handling and
 * tests are unaffected; the excerpt rides beside it to the owner surface.
 */
export class LocalAiError extends Error {
  readonly code: LocalAiErrorCode;
  /** Bounded, redacted engine output for this failure; absent when the engine said nothing. */
  readonly detail?: string[];

  constructor(code: LocalAiErrorCode, detail?: readonly string[]) {
    super(code);
    this.code = code;
    this.name = "LocalAiError";
    if (detail !== undefined) {
      const bounded = boundedErrorDetail(detail);
      if (bounded.length > 0) this.detail = bounded;
    }
  }
}

/** The fixed code for an unknown thrown value: our own codes pass through, everything else is generic. */
export function localAiErrorCode(error: unknown): LocalAiErrorCode {
  return error instanceof LocalAiError ? error.code : "LOCAL_AI_FAILED";
}
