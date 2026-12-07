import { definePlugin } from "nitro";

import { readEnv } from "platform/env";
import { startJobWorker } from "platform/jobs/worker";
import { closePorts, getPorts } from "platform/ports";

import "../jobs/handlers";

/**
 * Validates configuration at boot, so a misconfigured server exits instead of failing its first
 * request, starts the in-process jobs worker, and on shutdown stops the worker before closing the
 * database and Valkey connections it uses.
 *
 * Edge presets (Cloudflare, Vercel) have no long-lived process to poll from: there the in-process
 * worker never starts, and the `jobs:drain` scheduled task (see `nitro.config.ts`) drains the
 * same outbox once a minute instead. The eager connect also stays out of the way there — an
 * isolate should pay for its first connection on its first request, not at startup.
 */
const EDGE_PRESETS: Record<string, true> = {
  cloudflare_module: true,
  cloudflare_pages: true,
  vercel: true,
};

export default definePlugin((nitroApp) => {
  readEnv();

  if (Object.hasOwn(EDGE_PRESETS, import.meta.preset ?? "")) return;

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
