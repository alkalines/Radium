import { defineTask } from "nitro/task";

import { drainJobs } from "platform/jobs/drain";
import { getPorts } from "platform/ports";

import "../../src/jobs/handlers";

/**
 * Task `jobs:drain` (the file path is the name). Scheduled every minute in `nitro.config.ts`.
 *
 * This is the edge presets' job runner: Cloudflare Cron Triggers and Vercel Cron invoke it
 * because an edge isolate has no process polling the outbox (the lifecycle plugin does not start
 * the in-process worker there). On Bun/Node the same task also runs on schedule as a backstop
 * next to the in-process worker; concurrent drains are safe (claims are `FOR UPDATE SKIP LOCKED`
 * under a lease). The side-effect import above registers every domain handler, without which a
 * claimed job would fail visibly instead of running.
 *
 * Each invocation drains in batches until the outbox is quiet, capped so one cron tick stays
 * well inside platform time limits; whatever remains is picked up by the next minute's tick.
 * Worst-case pickup latency on edge is therefore about a minute plus handler time.
 */
const MAX_ROUNDS = 20;

export default defineTask({
  meta: { description: "Drain the jobs outbox (edge presets' scheduled job runner)" },
  async run() {
    const { db } = await getPorts();
    let rounds = 0;
    let more = false;
    do {
      more = await drainJobs(db);
      rounds++;
    } while (more && rounds < MAX_ROUNDS);
    return { result: { rounds, more } };
  },
});
