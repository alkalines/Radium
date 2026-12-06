import { wakeJobRunners } from "platform/jobs/enqueue";
import type { Bus } from "platform/ports/bus";
import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import type { SecretStore } from "platform/secrets/store";

import type { CaptureSink } from "./capture";
import { deliverContent } from "./export";
import { ingestRequest } from "./ingest";

/**
 * Longest the response path waits for content export after the request row is written. A slower
 * destination keeps sending in the background; nothing is replayed if the process stops.
 */
const CONTENT_EXPORT_WAIT_MS = 1_000;

/** What the server capture sink needs from its host: ingest, delivery and the job-runner wake. */
export type ServerCaptureSinkDeps = {
  db: Database;
  kv: Kv;
  secrets: SecretStore;
  bus: Bus;
};

/**
 * The server adapter behind capture's sink port: the existing ingest transaction (write lock,
 * whole-transaction retries, metadata-export enqueue), waking the job runners when a delivery
 * was enqueued, then the content export from the capturing request's memory with its bounded
 * wait. Failures propagate to the capture core, which logs and swallows them as before.
 */
export function createServerCaptureSink(deps: ServerCaptureSinkDeps): CaptureSink {
  return async ({ captured, sealBlob, content }) => {
    const ingested = await ingestRequest(deps.db, captured, sealBlob);
    if (ingested.enqueued) await wakeJobRunners(deps.bus);
    if (!ingested.request || !ingested.contentExport) return;

    const delivery = deliverContent(deps, ingested.request, content).catch(() =>
      console.error("[telemetry] content export failed"),
    );
    // Destinations must not hold the client's response or stream close for their full timeout.
    const waited = Promise.withResolvers<void>();
    const timer = setTimeout(waited.resolve, CONTENT_EXPORT_WAIT_MS);
    await Promise.race([delivery, waited.promise]);
    clearTimeout(timer);
  };
}
