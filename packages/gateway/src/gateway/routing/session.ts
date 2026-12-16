import type { ChatCompletions_RequestBody_Type } from "../openai/types";

const encoder = new TextEncoder();
const hashKeys = new Map<string, Promise<CryptoKey>>();

/**
 * Workspace-isolated HMAC of a routing-session fingerprint. The key is derived (HKDF) from the
 * deployment secret and the workspace, so equal conversations in two workspaces never share a
 * binding and hashes are not guessable. Bindings are ephemeral, so the secret choice only has to
 * be stable while the server runs.
 */
async function sessionHash(secret: string, workspace: string, value: string): Promise<string> {
  let key = hashKeys.get(workspace);
  if (!key) {
    key = crypto.subtle
      .importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"])
      .then((root) =>
        crypto.subtle.deriveKey(
          {
            name: "HKDF",
            hash: "SHA-256",
            salt: encoder.encode(workspace),
            info: encoder.encode("radium/v1/routing-session"),
          },
          root,
          { name: "HMAC", hash: "SHA-256", length: 256 },
          false,
          ["sign"],
        ),
      );
    // Bounded: a process serves a bounded set of workspaces, but never let the cache grow freely.
    if (hashKeys.size >= 1000) hashKeys.clear();
    hashKeys.set(workspace, key);
  }
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", await key, encoder.encode(value)));
  return Buffer.from(digest).toString("hex");
}

/**
 * Session identity used by session-affinity routing. `primary` is bound to a provider;
 * `fallback` is the previous-turn hash or the parent session, consulted when `primary`
 * has no binding. `isSubagent` children inherit without moving the parent's binding.
 */
export type RoutingSession = {
  primary: string;
  fallback?: string;
  isSubagent: boolean;
};

const MAX_ID_BYTES = 256;
const HASH_PART_BYTES = 100;

/** Explicit session headers, in CLIProxyAPI precedence order, with their key prefixes. */
const SESSION_HEADERS: Array<[header: string, prefix: string]> = [
  ["x-claude-code-session-id", "claude"],
  ["session-id", "codex"],
  ["session_id", "codex"],
  ["x-session-id", "header"],
  ["x-session-affinity", "affinity"],
  ["x-conversation-id", "conv"],
  ["x-thread-id", "thread"],
];

const PARENT_HEADERS = ["x-parent-session-id", "x-claude-code-parent-agent-id"];

/**
 * Derive the routing session from server-trusted chat context, request headers, and body.
 * Precedence: Chatroom chat ID, client session headers, body `session_id`,
 * `prompt_cache_key`, deprecated `user`, then a first-messages hash. Returns undefined when
 * the request has no user message to hash.
 */
export async function extractRoutingSession(
  request: ChatCompletions_RequestBody_Type,
  headers?: Headers,
  chatId?: string,
  hashing?: { workspace: string; secret: string },
): Promise<RoutingSession | undefined> {
  return extractRoutingSessionFromTexts(
    sessionTextsFromChatCompletions(request),
    headers,
    chatId,
    hashing,
    request,
  );
}

/** Body session fields every protocol surface may carry (absent fields are skipped). */
export type SessionBodyIds = {
  session_id?: string;
  prompt_cache_key?: string;
  user?: string;
};

/**
 * {@link extractRoutingSession} for a non-Chat-Completions surface: the same precedence (chat,
 * headers, body ids) and the same first-messages hash, fed with the surface's texts and body ids
 * instead of an OpenAI-shaped request.
 */
export async function extractRoutingSessionFromTexts(
  texts: { system?: string; user?: string; assistant?: string },
  headers?: Headers,
  chatId?: string,
  hashing?: { workspace: string; secret: string },
  body?: SessionBodyIds,
): Promise<RoutingSession | undefined> {
  const explicit = explicitSessionIdFromParts(chatId, headers, body);

  if (explicit) {
    const parent = headers ? firstValidHeader(headers, PARENT_HEADERS) : undefined;
    if (parent) {
      const prefix = explicit.key.slice(0, explicit.key.indexOf(":"));
      return { primary: explicit.key, fallback: `${prefix}:${parent}`, isSubagent: true };
    }
    return { primary: explicit.key, isSubagent: false };
  }

  if (!hashing) return undefined;
  return await messageHashSessionFromTexts(
    texts.system,
    texts.user,
    texts.assistant,
    hashing.workspace,
    hashing.secret,
  );
}

/** First system/user/assistant texts of a Chat Completions request, for the hash fallback. */
function sessionTextsFromChatCompletions(request: ChatCompletions_RequestBody_Type) {
  let system: string | undefined;
  let user: string | undefined;
  let assistant: string | undefined;
  for (const message of request.messages) {
    const text = messageText(message.content);
    if (!text) continue;
    if ((message.role === "system" || message.role === "developer") && system === undefined) {
      system = text;
    } else if (message.role === "user" && user === undefined) {
      user = text;
    } else if (message.role === "assistant" && assistant === undefined) {
      assistant = text;
    }
  }
  return { system, user, assistant };
}

/**
 * First system/user/assistant texts of canonical model messages, for the hash fallback on the
 * non-Chat-Completions surfaces. Content text is the string content or the joined text parts.
 */
export function sessionTextsFromModelMessages(
  messages: readonly { role: string; content: unknown }[],
) {
  let system: string | undefined;
  let user: string | undefined;
  let assistant: string | undefined;
  for (const message of messages) {
    const text = messageText(message.content);
    if (!text) continue;
    if ((message.role === "system" || message.role === "developer") && system === undefined) {
      system = text;
    } else if (message.role === "user" && user === undefined) {
      user = text;
    } else if (message.role === "assistant" && assistant === undefined) {
      assistant = text;
    }
  }
  return { system, user, assistant };
}

/**
 * The client's own session id, unprefixed, when it sent one: the routing session's header,
 * body `session_id` or `prompt_cache_key` (never `user`, a chat or a message hash). Coding
 * agents send theirs (OpenCode: `x-session-id: ses_…`), which Activity uses to join their
 * Gateway calls to the agent session so its local usage is not counted twice.
 */
export function clientSessionId(request: ChatCompletions_RequestBody_Type, headers?: Headers) {
  return explicitClientSessionId(headers, request);
}

/** The client's explicit session id from headers and body fields, without a message hash. */
export function explicitClientSessionId(headers: Headers | undefined, body?: SessionBodyIds) {
  return explicitSessionIdFromParts(undefined, headers, body)?.client;
}

function explicitSessionIdFromParts(
  chatId: string | undefined,
  headers: Headers | undefined,
  body: SessionBodyIds | undefined,
): { key: string; client?: string } | undefined {
  if (chatId) return { key: `chat:${chatId}` };

  if (headers) {
    for (const [header, prefix] of SESSION_HEADERS) {
      const value = normalizeId(headers.get(header));
      if (value) return { key: `${prefix}:${value}`, client: value };
    }
  }

  // `user` names an end user, not a session.
  const bodyIds: Array<[value: string | undefined, prefix: string, session: boolean]> = [
    [body?.session_id, "session", true],
    [body?.prompt_cache_key, "pck", true],
    [body?.user, "user", false],
  ];
  for (const [rawValue, prefix, session] of bodyIds) {
    const value = normalizeId(rawValue);
    if (value) return { key: `${prefix}:${value}`, ...(session ? { client: value } : {}) };
  }
  return undefined;
}

function firstValidHeader(headers: Headers, names: string[]) {
  for (const name of names) {
    const value = normalizeId(headers.get(name));
    if (value) return value;
  }
  return undefined;
}

/**
 * Hash bounded first messages with a workspace-specific secret. Later turns retain the first
 * turn's key as fallback so the initial binding can be reused.
 */
async function messageHashSessionFromTexts(
  system: string | undefined,
  user: string | undefined,
  assistant: string | undefined,
  workspace: string,
  secret: string,
): Promise<RoutingSession | undefined> {
  if (!user) return undefined;
  const first = JSON.stringify([
    truncateBytes(system ?? "", HASH_PART_BYTES),
    truncateBytes(user, HASH_PART_BYTES),
  ]);
  const firstTurn = `msg:${await sessionHash(secret, workspace, first)}`;
  if (!assistant) return { primary: firstTurn, isSubagent: false };
  const withReply = `msg:${await sessionHash(secret, workspace, JSON.stringify([first, truncateBytes(assistant, HASH_PART_BYTES)]))}`;
  return { primary: withReply, fallback: firstTurn, isSubagent: false };
}

function messageText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;

  const texts: string[] = [];
  for (const part of content) {
    if (part && typeof part === "object" && "text" in part && typeof part.text === "string") {
      texts.push(part.text);
    }
  }
  return texts.length > 0 ? texts.join(" ") : undefined;
}

/** Truncate to a byte budget without splitting a UTF-8 code point. */
function truncateBytes(text: string, maxBytes: number) {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= maxBytes) return text;
  return new TextDecoder().decode(bytes.slice(0, maxBytes)).replace(/\uFFFD$/, "");
}

/** Trimmed, control-character-free IDs up to 256 bytes; longer IDs are rejected. */
function normalizeId(value: string | null | undefined) {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  // oxlint-disable-next-line eslint/no-control-regex -- Reject control characters in routing IDs.
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  if (new TextEncoder().encode(trimmed).length > MAX_ID_BYTES) return undefined;
  return trimmed;
}
