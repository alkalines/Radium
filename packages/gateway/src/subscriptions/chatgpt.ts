import {
  type ChatGPTTokens,
  type CreateChatGPTHandlerOptions,
  createChatGPTHandler,
} from "@opencoredev/loginwithchatgpt-server";

import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import type { SecretStore } from "platform/secrets/store";
import {
  CHATGPT_SESSION_COOKIE,
  createRateLimitStore,
  createSessionStore,
} from "./chatgpt-session";

/** AI SDK provider package whose credentials are a ChatGPT session cookie rather than an API key. */
export const CHATGPT_SUBSCRIPTION_NPM = "@opencoredev/loginwithchatgpt-ai";

/** Where the ChatGPT subscription handler is mounted; also the base path of its proxy fetch. */
export const CHATGPT_SUBSCRIPTION_PATH = "/api/subscription/chatgpt-subscription";

/**
 * Services the ChatGPT login flow, token reads and proxy fetch use. The signing secret and
 * site URL arrive as config values (the host's `LWC_SECRET`/`SITE_URL`), never as `ServerEnv`.
 */
export type ChatGPTSubscriptionDeps = {
  db: Database;
  kv: Kv;
  secrets: SecretStore;
  subscriptionSecret?: string;
  siteUrl: string;
};

/** `LWC_SECRET` is not configured, so no ChatGPT session can be signed, read or proxied. */
export class SubscriptionNotConfiguredError extends Error {
  constructor() {
    super("ChatGPT subscriptions are disabled: set LWC_SECRET in the server environment.");
    this.name = "SubscriptionNotConfiguredError";
  }
}

/**
 * `overrides.fetch` is the library's raw upstream fetch (Codex and token requests), used to read
 * usage-limit headers the proxy drops. Token export is enabled only by {@link getChatGPTTokens}.
 */
export function createHandler(
  deps: ChatGPTSubscriptionDeps,
  overrides: Pick<CreateChatGPTHandlerOptions, "fetch" | "dangerouslyAllowTokenExport"> = {},
) {
  if (!deps.subscriptionSecret) throw new SubscriptionNotConfiguredError();
  const site = new URL(deps.siteUrl);

  return createChatGPTHandler({
    basePath: CHATGPT_SUBSCRIPTION_PATH,
    secret: deps.subscriptionSecret,
    sessionStore: createSessionStore(deps),
    cookieName: CHATGPT_SESSION_COOKIE,
    cookie: { sameSite: "Lax", secure: site.protocol === "https:" },
    allowedOrigins: [site.origin],
    responsesProxy: { rateLimit: { store: createRateLimitStore(deps.kv) } },
    ...overrides,
  });
}

/**
 * Creates the request-scoped fetch consumed by the ChatGPT AI SDK provider. `upstreamFetch`
 * replaces the library's raw fetch to the Codex backend.
 */
export function createChatGPTSubscriptionFetch(
  deps: ChatGPTSubscriptionDeps,
  sessionCookie: string,
  upstreamFetch?: typeof fetch,
): typeof fetch {
  const handler = createHandler(deps, upstreamFetch ? { fetch: upstreamFetch } : {});
  const sourceRequest = new Request(
    `https://radium.internal${CHATGPT_SUBSCRIPTION_PATH}/responses`,
    { headers: { cookie: sessionCookie } },
  );
  return handler.proxyFetch(sourceRequest);
}

/**
 * Fresh access token and account ID of a stored ChatGPT session, for the usage poll. Tokens stay
 * inside the calling server code; `undefined` when the session is gone.
 */
export async function getChatGPTTokens(
  deps: ChatGPTSubscriptionDeps,
  sessionCookie: string,
): Promise<ChatGPTTokens | undefined> {
  const handler = createHandler(deps, { dangerouslyAllowTokenExport: true });
  return await handler.getTokens(
    new Request(`https://radium.internal${CHATGPT_SUBSCRIPTION_PATH}/session`, {
      headers: { cookie: sessionCookie },
    }),
  );
}
