/**
 * Drizzle schema aggregation for the host: every fragment lives in the platform package
 * (`platform/db/schema`, one migration history) and this entrypoint — the one drizzle-kit
 * reads (`drizzle.config.ts`) — re-exports them all. Domain extractions move their fragments
 * into their own packages and add them here.
 */
export * from "platform/db/schema";
