import { definePlugin } from "nitro";

import { readEnv } from "platform/env";
import { startJobWorker } from "platform/jobs/worker";
import { closePorts, getPorts } from "platform/ports";

import "../jobs/handlers";

/**
 * Validates configuration at boot, so a misconfigured server exits instead of failing its first
 * request, starts the in-process jobs worker, and on shutdown stops the worker before closing the
 * database and Valkey connections it uses. Edge presets have no process to poll from and replace
 * the worker with a scheduled drain (T13).
 */
export default definePlugin((nitroApp) => {
  readEnv();

  // Connect eagerly so the first request does not pay for it; failures are retried per request.
  getPorts().catch((error: unknown) => {
    console.error("[server] could not connect to Postgres/Valkey", error);
  });

  const jobs = startJobWorker(getPorts);

  nitroApp.hooks?.hook("close", async () => {
    await jobs.stop();
    await closePorts();
  });
});
