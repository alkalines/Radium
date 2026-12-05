/**
 * Drizzle schema entrypoint read by drizzle-kit. Each domain adds its tables in a sibling file and
 * re-exports it here. Primary keys are `text`: imported rows keep their Convex/Better Auth IDs
 * verbatim because E2EE AAD binds them; new rows use UUIDv7 (`../id.ts`).
 */
export * from "./auth";
export * from "./e2ee";
export * from "./workspaces";
export * from "./projects";
export * from "./preferences";
export * from "./secrets";
export * from "./jobs";
export * from "./files";
export * from "./logging";
export * from "./gateway-keys";
export * from "./chats";
export * from "./tools";
export * from "./workers";
export * from "./acp";
export * from "./usage";
export * from "./telemetry";
export * from "./notifications";
