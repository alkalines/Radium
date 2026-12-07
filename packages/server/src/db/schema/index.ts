/**
 * Drizzle schema aggregation for the host (one migration history): the platform package's
 * fragments (`platform/db/schema`) plus each extracted domain package's fragments, re-exported
 * here — the one entrypoint drizzle-kit reads (`drizzle.config.ts`). Domain extractions move
 * their fragment into their own package and add it here.
 */
export * from "platform/db/schema";
export * from "gateway/db/schema";
export * from "agent-runtime/db/schema";
export * from "observability/db/schema";
