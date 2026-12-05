/**
 * Registers every job handler for the worker. Each domain that owns a job type adds
 * `import "../<domain>/jobs";` here, where that module calls `defineJob` at module scope. The
 * host lifecycle imports this file before starting the platform job worker, so a process that
 * drains has every handler even if no request has touched the domain yet; a type missing here
 * fails visibly on drain (`last_error`).
 */
import { defineJob } from "platform/jobs/registry";
import { getPorts } from "platform/ports";
import {
  WORKSPACE_MEMBER_REMOVED_JOB,
  workspaceMemberRemovedPayloadSchema,
} from "platform/workspaces/members";

import { createMemberRemovedHandler } from "../chats/member-removal";

// Chatroom's member-removal reaction: the platform enqueues this type (schema registered
// producer-side in `platform/workspaces/members`); the handler lives with chatroom.
defineJob(
  WORKSPACE_MEMBER_REMOVED_JOB,
  workspaceMemberRemovedPayloadSchema,
  createMemberRemovedHandler(async () => (await getPorts()).db),
);

import "../usage/pricing";
import "../notifications/jobs";
import "../telemetry/gc";
import "../telemetry/export";
