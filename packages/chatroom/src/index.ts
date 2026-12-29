import { Hono } from "hono";

import { createChatRoutes } from "./chats/http";
import type { ChatroomDeps } from "./deps";

/**
 * The chatroom service the host composition root creates once per process from explicit deps
 * (see `deps.ts`) and hands to its HTTP surface. The tRPC fragments (`chats/router.ts`,
 * `tools/router.ts`) stay plain constants like the platform/gateway routers: their procedures
 * read the per-request database and the host-wired ports (completion, Worker selection, ACP)
 * from the platform context instead of closing over this object.
 */
export type ChatroomService = {
  deps: ChatroomDeps;
  /** AI SDK chat routes (`POST /api/chat`, `GET /api/chat/:id/stream`), bound to these deps. */
  chatRoutes: Hono;
};

/** Bind the chatroom HTTP surface to `deps`; the host's one composition root calls this once. */
export function createChatroom(deps: ChatroomDeps): ChatroomService {
  return {
    deps,
    chatRoutes: createChatRoutes(async () => deps),
  };
}

export { chatsRouter } from "./chats/router";
export { createChatRoutes } from "./chats/http";
export { chatKeyProcedures } from "./chats/keys";
export { toolsRouter } from "./tools/router";
export {
  acpDeletionInput,
  CHAT_DELETED_JOB,
  chatDeletedPayloadSchema,
  TELEMETRY_GC_JOB,
  telemetryGcPayloadSchema,
  type AcpDeletionInput,
  type ChatDeletedPayload,
} from "./chats/deletion";
export * from "./deps";
export { systemSkills } from "./skills/built-in";
