/**
 * Drizzle schema fragments owned by the agent-runtime package. The host aggregates these with the
 * platform fragments (`packages/server/src/db/schema/index.ts`) so the deployment keeps one
 * migration history; table names are unchanged from the monolith. The `workers` identity table and
 * `project_folders` stay in the platform fragment (see `platform/db/schema/workers`).
 */
export * from "./workers";
export * from "./metrics";
export * from "./acp";
export * from "./local-ai";
export * from "./usage";
