import { createSyncHandler, syncJob, syncPayload } from "gateway/gateway/model-sync";
/**
 * Registers every job handler for the worker. Handler factories owned by other packages are
 * bound here to this process's ports/services; a package that registers at module scope is
 * side-effect-imported below. The host lifecycle imports this file before starting the platform
 * job worker, so a process that drains has every handler even if no request has touched the
 * domain yet; a type missing here fails visibly on drain (`last_error`).
 */
import { CHAT_DELETED_JOB, chatDeletedPayloadSchema } from "chatroom/chats/deletion";
import { createMemberRemovedHandler } from "chatroom/chats/member-removal";
import {
  ANNOUNCE_NOTIFICATIONS_JOB,
  announceNotificationsPayloadSchema,
  createAnnounceNotificationsHandler,
  createPushNotificationHandler,
  PUSH_NOTIFICATION_JOB,
  pushNotificationPayloadSchema,
} from "observability/notifications/jobs";
import { webPushConfig } from "observability/notifications/push";
import {
  createDeliverTelemetryHandler,
  DELIVER_TELEMETRY_JOB,
  deliverTelemetryPayloadSchema,
} from "observability/telemetry/export";
import {
  createTelemetryGcHandler,
  TELEMETRY_GC_JOB,
  telemetryGcPayloadSchema,
} from "observability/telemetry/gc";
import { readEnv } from "platform/env";
import { defineJob } from "platform/jobs/registry";
import { getPorts } from "platform/ports";
import {
  WORKSPACE_MEMBER_REMOVED_JOB,
  workspaceMemberRemovedPayloadSchema,
} from "platform/workspaces/members";

import { createChatDeletedHandler } from "agent-runtime/acp/chat-deleted";
import { getServices } from "../http/services";

// Chatroom's member-removal reaction: the platform enqueues this type (schema registered
// producer-side in `platform/workspaces/members`); the handler lives with chatroom.
defineJob(
  WORKSPACE_MEMBER_REMOVED_JOB,
  workspaceMemberRemovedPayloadSchema,
  createMemberRemovedHandler(async () => (await getPorts()).db),
);

// Chat deletion's ACP reaction: chatroom enqueues this type in the deletion transaction
// (schema registered producer-side in `chatroom/chats/deletion`, imported first above so its
// `telemetry:gc` producer registration lands before telemetry's handler below); the handler
// lives with the agent-runtime package, registered here by the host.
defineJob(
  CHAT_DELETED_JOB,
  chatDeletedPayloadSchema,
  createChatDeletedHandler(
    async () => (await getPorts()).db,
    async () => (await getPorts()).kv,
  ),
);

// Observability's jobs: the push fallback and Tab announcement of a notification, the
// telemetry garbage collection (its producer type was registered above with chatroom's
// deletion schema), and metadata delivery to privacy-mode destinations.
defineJob(
  PUSH_NOTIFICATION_JOB,
  pushNotificationPayloadSchema,
  createPushNotificationHandler(async () => ({
    db: (await getPorts()).db,
    config: webPushConfig(readEnv()),
  })),
);
defineJob(
  ANNOUNCE_NOTIFICATIONS_JOB,
  announceNotificationsPayloadSchema,
  createAnnounceNotificationsHandler(async () => (await getPorts()).kv),
);
defineJob(
  TELEMETRY_GC_JOB,
  telemetryGcPayloadSchema,
  createTelemetryGcHandler(async () => (await getPorts()).db),
);
defineJob(
  DELIVER_TELEMETRY_JOB,
  deliverTelemetryPayloadSchema,
  createDeliverTelemetryHandler(async () => {
    const { ports, secrets } = await getServices();
    return { db: ports.db, kv: ports.kv, secrets };
  }),
);

import "agent-runtime/usage/pricing";

defineJob(
  syncJob,
  syncPayload,
  createSyncHandler(async () => (await getServices()).gateway.deps),
);
