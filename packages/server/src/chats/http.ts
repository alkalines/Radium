import { UI_MESSAGE_STREAM_HEADERS } from "ai";
import { Hono } from "hono";

import { readSession } from "platform/auth/session";
import type { Services } from "../http/services";
import { authorizeChat } from "./access";
import { handleChatTurn } from "./turn";

/**
 * The AI SDK chat protocol (`DefaultChatTransport`, `useChat({ resume: true })`):
 * `POST /api/chat` runs a turn (`handleChatTurn`); `GET /api/chat/:id/stream` attaches any Tab to
 * the running generation.
 */
export function chatRoutes(services: () => Promise<Services>) {
  const app = new Hono();

  app.post("/api/chat", async (c) => handleChatTurn(await services(), c.req.raw));

  /**
   * The full replay of the chat's running generation for a reader of the chat, or `204` when none
   * runs or it already finished. The reply is persisted before its stream ends, so `204` always
   * means the saved messages are complete; clients refetch them then.
   */
  app.get("/api/chat/:id/stream", async (c) => {
    const { auth, ports, chatStreams } = await services();
    const session = await readSession(auth, c.req.raw.headers);
    if (!session) return c.json({ error: "Unauthorized" }, 401);

    const access = await authorizeChat(ports.db, c.req.param("id"), session.identity.id);
    if (!access) return c.json({ error: "Not found" }, 404);
    const streamId = access.chat.activeStreamId;
    if (!streamId) return c.body(null, 204);

    const stream = await chatStreams.resumeExistingStream(streamId);
    if (!stream) return c.body(null, 204);
    return new Response(stream.pipeThrough(new TextEncoderStream()), {
      headers: UI_MESSAGE_STREAM_HEADERS,
    });
  });

  return app;
}
