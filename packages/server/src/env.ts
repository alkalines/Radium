/**
 * The server's environment schema and reader live in the platform package (`platform/env`);
 * this host module re-exports them so server code and scripts keep one import path for config.
 */
export * from "platform/env";
