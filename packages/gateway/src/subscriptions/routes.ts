import type { ChatGPTHandler } from "@opencoredev/loginwithchatgpt-server";
import { TRPCError } from "@trpc/server";
import { getHTTPStatusCodeFromError } from "@trpc/server/http";
import { OPENAI_CODEX_SLUG } from "contracts/gateway/provider";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

import { readSession } from "platform/auth/session";
import type { GatewayDeps } from "../deps";
import { invalidateGatewayConfiguration } from "../gateway/providers";
import { loadWorkspaceAccess } from "platform/workspaces/access";
import { bindOAuthCredential, unbindOAuthCredential } from "./bind";
import {
  CHATGPT_SUBSCRIPTION_PATH,
  SubscriptionNotConfiguredError,
  createHandler,
} from "./chatgpt";
import { readSessionCookie } from "./chatgpt-session";

/** The body fields of the library's `/status` and `/session` answers the binding reads. */
type SessionBody = {
  status?: string;
  user?: { accountId?: unknown; email?: unknown; plan?: unknown };
};

async function readJson(response: { json(): Promise<unknown> }): Promise<SessionBody | undefined> {
  try {
    return (await response.json()) as SessionBody;
  } catch {
    return undefined;
  }
}

/**
 * Device login, session state, model discovery, logout and inference proxying of the ChatGPT
 * subscription (`/api/subscription/chatgpt-subscription/*`), for the owner of `?workspace=`. Each
 * completed login adds a workspace credential: `/login` starts a fresh session whenever the
 * browser's current session is already authenticated, so connecting another account never
 * overwrites a connected one. The route is same-origin with the web app, so it sets no CORS
 * headers; the library rejects cross-origin POSTs itself.
 */
export function createSubscriptionRoutes(resolveDeps: () => Promise<GatewayDeps>) {
  const app = new Hono();

  app.on(["GET", "POST"], `${CHATGPT_SUBSCRIPTION_PATH}/*`, async (c) => {
    const resolved = await resolveDeps();
    const request = c.req.raw;

    const session = resolved.auth ? await readSession(resolved.auth, request.headers) : null;
    const workspaceId = new URL(request.url).searchParams.get("workspace");
    const loadAccess = resolved.workspaceAccess ?? loadWorkspaceAccess;
    const workspace =
      session && workspaceId
        ? await loadAccess(resolved.store.db, {
            workspace: workspaceId,
            userId: session.identity.id,
          })
        : null;
    if (workspace?.role !== "owner") return c.json({ error: "Unauthorized" }, 401);

    const deps = {
      db: resolved.store.db,
      kv: resolved.kv,
      secrets: resolved.secrets,
      subscriptionSecret: resolved.config.subscriptionSecret,
      siteUrl: resolved.config.siteUrl,
    };
    let handler: ChatGPTHandler;
    try {
      handler = createHandler(deps);
    } catch (error) {
      if (error instanceof SubscriptionNotConfiguredError) {
        return c.json({ error: error.message }, 503);
      }
      throw error;
    }

    const path = new URL(request.url).pathname;
    const sessionCookie = readSessionCookie(request.headers.get("cookie"));

    // The library restarts login inside the cookie's session, which would replace that account's
    // tokens. Dropping the cookie makes it issue a new session; the old one stays bound.
    let forwarded = request;
    if (path.endsWith("/login") && sessionCookie) {
      const current = await handler.getSession(request);
      if (current.status === "authenticated") {
        const headers = new Headers(request.headers);
        headers.delete("cookie");
        forwarded = new Request(request, { headers });
      }
    }

    const response = await handler.handler(forwarded);
    const body = await readJson(response.clone());

    // Bind authenticated sessions; clear a binding on logout or an observed expired session.
    // An unauthenticated status clears it only while the request still carries its cookie.
    try {
      let changed = false;
      if (path.endsWith("/status") && body?.status === "authenticated") {
        if (sessionCookie) {
          changed = await bindOAuthCredential(deps, {
            workspaceId: workspace.id,
            provider: OPENAI_CODEX_SLUG,
            account: typeof body.user?.accountId === "string" ? body.user.accountId : undefined,
            credentials: { sessionCookie },
            preview: {
              account:
                (typeof body.user?.email === "string" && body.user.email) ||
                "Connected ChatGPT account",
            },
            plan: typeof body.user?.plan === "string" ? body.user.plan : undefined,
          });
        }
      } else if (
        sessionCookie &&
        (path.endsWith("/logout") ||
          ((path.endsWith("/status") || path.endsWith("/session")) &&
            (body?.status === "expired" || body?.status === "unauthenticated")))
      ) {
        changed = await unbindOAuthCredential(deps, {
          workspaceId: workspace.id,
          provider: OPENAI_CODEX_SLUG,
          credentials: { sessionCookie },
        });
      }
      if (changed) await invalidateGatewayConfiguration(deps, workspace);
    } catch (error) {
      if (!(error instanceof TRPCError)) throw error;
      return c.json(
        { error: error.message },
        getHTTPStatusCodeFromError(error) as ContentfulStatusCode,
      );
    }

    return response;
  });

  return app;
}
