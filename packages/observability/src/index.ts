/**
 * The sink-layer service the host composition root creates once per process. Like the platform,
 * gateway, chatroom and agent-runtime packages, the tRPC fragments stay plain constants: their
 * procedures read the per-request database from the platform context instead of closing over a
 * service object. The host seams are {@link createObservability} (capture and the notify sinks
 * the gateway/chatroom packages consume through their ports) and the job-handler factories the
 * host registers in its `jobs/handlers.ts`.
 */
export { createObservability, type ObservabilityDeps, type ObservabilityService } from "./deps";
export { notificationsRouter } from "./notifications/router";
export {
  ANNOUNCE_NOTIFICATIONS_JOB,
  announceNotificationsPayloadSchema,
  createAnnounceNotificationsHandler,
  createPushNotificationHandler,
  PUSH_NOTIFICATION_JOB,
  pushNotificationPayloadSchema,
} from "./notifications/jobs";
export { notifyBestEffort } from "./notifications/notify";
export { notifySession } from "./notifications/session";
export { telemetryRouter } from "./telemetry/router";
export {
  createCapture,
  type CaptureHasher,
  type CaptureSealer,
  type CaptureSealerFactory,
  type CaptureSink,
  type CreateCaptureDeps,
} from "./telemetry/capture";
export { createCapsuleCaptureSealer } from "./telemetry/capsule-sealer";
export {
  createDeliverTelemetryHandler,
  DELIVER_TELEMETRY_JOB,
  deliverTelemetryPayloadSchema,
} from "./telemetry/export";
export {
  createTelemetryGcHandler,
  TELEMETRY_GC_JOB,
  telemetryGcPayloadSchema,
} from "./telemetry/gc";
export { createServerCaptureSink } from "./telemetry/server-sink";
export { usageActivityProcedures } from "./usage/router";
