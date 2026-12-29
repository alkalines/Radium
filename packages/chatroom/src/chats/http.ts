import { UI_MESSAGE_STREAM_HEADERS } from "ai";
import { Hono } from "hono";

import { readSession } from "platform/auth/session";
import { takeRateLimit } from "platform/rate-limit/limits";

import type { ChatroomDeps } from "../deps";
import { fetchProxiedImage } from "../openui/image-proxy";
import { authorizeChat } from "./access";
import { keepChatAlive } from "./keepalive";
import { handleChatTurn } from "./turn";

/**
 * The AI SDK chat protocol (`DefaultChatTransport`, `useChat({ resume: true })`):
 * `POST /api/chat` runs a turn (`handleChatTurn`); `GET /api/chat/:id/stream` attaches any Tab to
 * the running generation; `GET /api/openui/image` serves Rich UI images through the anonymous
 * image proxy. `deps` resolves the host's chatroom deps per request, as the gateway routes resolve
 * theirs.
 */
export function createChatRoutes(deps: () => Promise<ChatroomDeps>) {
  const app = new Hono();

  app.post("/api/chat", async (c) => {
    const response = await handleChatTurn(await deps(), c.req.raw);
    if (!response.ok || !response.body) return response;
    return new Response(keepChatAlive(response.body), response);
  });

  /**
   * The full replay of the chat's running generation for a reader of the chat, or `204` when none
   * runs or it already finished. The reply is persisted before its stream ends, so `204` always
   * means the saved messages are complete; clients refetch them then.
   */
  app.get("/api/chat/:id/stream", async (c) => {
    const { auth, db, chatStreams } = await deps();
    const session = await readSession(auth, c.req.raw.headers);
    if (!session) return c.json({ error: "Unauthorized" }, 401);

    const access = await authorizeChat(db, c.req.param("id"), session.identity.id);
    if (!access) return c.json({ error: "Not found" }, 404);
    const streamId = access.chat.activeStreamId;
    if (!streamId) return c.body(null, 204);

    const stream = await chatStreams.resumeExistingStream(streamId);
    if (!stream) return c.body(null, 204);
    return new Response(keepChatAlive(stream.pipeThrough(new TextEncoderStream())), {
      headers: UI_MESSAGE_STREAM_HEADERS,
    });
  });

  /**
   * A Rich UI `Image(src)` for a signed-in user, fetched anonymously by `fetchProxiedImage` so the
   * viewer's browser never contacts the image host. Refusals are small JSON bodies that never echo
   * the URL.
   */
  app.get("/api/openui/image", async (c) => {
    // Only the app itself may load it: another site embedding it would ride the user's cookie.
    const site = c.req.header("Sec-Fetch-Site");
    if (site && site !== "same-origin") return c.json({ error: "Forbidden" }, 403);

    const { auth, kv } = await deps();
    const session = await readSession(auth, c.req.raw.headers);
    if (!session) return c.json({ error: "Unauthorized" }, 401);

    const limited = await takeRateLimit(kv, "openUiImage", session.identity.id);
    if (!limited.ok) {
      const retryAfter = String(Math.max(1, Math.ceil(limited.retryAfterMs / 1000)));
      return c.json({ error: "Too many requests" }, 429, { "Retry-After": retryAfter });
    }

    const result = await fetchProxiedImage(c.req.query("url") ?? "", { signal: c.req.raw.signal });
    if (!result.ok) {
      const headers = result.reason === "busy" ? { "Retry-After": "1" } : undefined;
      return c.json({ error: result.reason }, result.status, headers);
    }
    return new Response(result.body, { status: result.status, headers: result.headers });
  });

  return app;
}
