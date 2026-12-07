import type { NotifyPort } from "chatroom/deps";
import type { GatewayCapture } from "gateway/deps";
import type { Bus } from "platform/ports/bus";
import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import type { SecretStore } from "platform/secrets/store";

import { notifyBestEffort, type NotificationInput, type Notified } from "./notifications/notify";
import { notifySession } from "./notifications/session";
import { createCapture } from "./telemetry/capture";
import { createCapsuleCaptureSealer } from "./telemetry/capsule-sealer";
import { TelemetryHasher } from "./telemetry/hash";
import { createServerCaptureSink } from "./telemetry/server-sink";

/**
 * Everything the observability package needs from its host, created once per process: the
 * database, Valkey, bus and Secret Store the ingest/delivery adapters run over, and the auth
 * secret value the telemetry hasher derives workspace keys from (the host's
 * `BETTER_AUTH_SECRET`, passed in by the host wiring instead of as the whole environment).
 */
export type ObservabilityDeps = {
  db: Database;
  kv: Kv;
  bus: Bus;
  secrets: SecretStore;
  authSecret: string;
};

/**
 * The sink implementations the gateway and chatroom packages consume, bound to {@link ObservabilityDeps}:
 * telemetry capture (the server sink and capsule sealer behind the capture port), best-effort
 * notification creation (the platform context's `notifyBestEffort` and the gateway's notify
 * port) and session-end delivery (chatroom's `NotifyPort`). The tRPC fragments stay plain
 * constants like the other packages': their procedures read the per-request database from the
 * platform context instead of closing over this object.
 */
export type ObservabilityService = {
  deps: ObservabilityDeps;
  /** Telemetry capture start of the gateway package's capture port; see `createCapture`. */
  capture: GatewayCapture;
  /** Best-effort notification creation in the producer's transaction (savepoint semantics). */
  notifyBestEffort: (db: Database, input: NotificationInput) => Promise<Notified | null>;
  /** Session-end notification delivery for chatroom turns; see {@link NotifyPort}. */
  notifySession: NotifyPort;
};

/** Bind the observability sinks to `deps`; the host's one composition root calls this once. */
export function createObservability(deps: ObservabilityDeps): ObservabilityService {
  return {
    deps,
    capture: createCapture({
      sink: createServerCaptureSink(deps),
      hasher: (workspaceId) => new TelemetryHasher(deps.authSecret, workspaceId),
      seal: createCapsuleCaptureSealer(deps.db),
    }),
    notifyBestEffort,
    notifySession,
  };
}
