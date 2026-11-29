import {
  createLoggingEnvelope,
  isLoggingEnvelopeWithinLimits,
  LOGGING_PRODUCT,
  LOGGING_SOURCES,
  type LoggingEventInput,
  type LoggingLevel,
} from "contracts/logging";

export type ServerLogInput = Omit<LoggingEventInput, "product" | "source">;
type ServerLogFields = Omit<ServerLogInput, "event" | "level">;

/**
 * Best-effort server logger. Invalid envelopes and sink failures are ignored so operational logging
 * cannot change the behavior of the observed operation. Callers pass only operational context:
 * never secrets, prompts, model output, or user content (sensitive-shaped metadata keys are
 * rejected, free-form messages are not inspected).
 */
export function logOperationalEvent(input: ServerLogInput): void {
  try {
    const envelope = createLoggingEnvelope({
      ...input,
      product: LOGGING_PRODUCT,
      source: LOGGING_SOURCES.backend,
    });
    if (!isLoggingEnvelopeWithinLimits(envelope)) return;
    console.log(JSON.stringify(envelope));
  } catch {
    // Logging must never change the behavior of the operation being observed.
  }
}

function write(level: LoggingLevel, event: string, fields: ServerLogFields = {}): void {
  logOperationalEvent({ level, event, ...fields });
}

/** Level-specific façade over the shared bounded operational event envelope. */
export const logger = {
  debug: (event: string, fields?: ServerLogFields) => write("debug", event, fields),
  error: (event: string, fields?: ServerLogFields) => write("error", event, fields),
  info: (event: string, fields?: ServerLogFields) => write("info", event, fields),
  warn: (event: string, fields?: ServerLogFields) => write("warn", event, fields),
};
