/**
 * Drizzle schema fragments owned by the observability package. The host aggregates these with the
 * platform fragments (`packages/server/src/db/schema/index.ts`) so the deployment keeps one
 * migration history; table names are unchanged from the monolith.
 */
export * from "./notifications";
export * from "./telemetry";
