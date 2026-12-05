import {
  CODE_MODE_INTERACTION_TIMEOUT_MS,
  type CodeModeInteractionKind,
  type CodeModeInteractionResponse,
  codeModeInteractionResponseSchema,
} from "contracts/chatroom/tools";

import { newId } from "platform/db/id";
import { defineScript, type Kv } from "platform/ports/kv";

/**
 * Prompts a running Code Mode program waits on. The chat turn opens one when an inner call needs
 * the user, streams its id in the `execute` call's progress, and polls {@link interactionResponse}
 * until the browser answers through `tools.answerInteraction`. One Valkey hash per prompt
 * (`chatId`, `userId`, `kind`, `response` once answered) with a TTL past the answer deadline, so an
 * abandoned prompt expires on its own.
 */

/** Kept past the answer deadline so the waiting turn, not the TTL, normally deletes the key. */
const EXPIRY_GRACE_MS = 60_000;

function interactionKey(id: string): string {
  return `codemode:interaction:${id}`;
}

const OPEN = defineScript(`
redis.call('HSET', KEYS[1], 'chatId', ARGV[1], 'userId', ARGV[2], 'kind', ARGV[3])
redis.call('PEXPIRE', KEYS[1], ARGV[4])
return 1
`);

/** Stores the response only for the opening user, once, and only if the kind matches. */
const ANSWER = defineScript(`
local user = redis.call('HGET', KEYS[1], 'userId')
if not user or user ~= ARGV[1] then return 'gone' end
if redis.call('HEXISTS', KEYS[1], 'response') == 1 then return 'answered' end
if redis.call('HGET', KEYS[1], 'kind') ~= ARGV[2] then return 'mismatch' end
redis.call('HSET', KEYS[1], 'response', ARGV[3])
return 'ok'
`);

/** Opens a prompt for `userId` on `chatId`. Callers authorized the chat request first. */
export async function openInteraction(
  kv: Kv,
  input: { chatId: string; userId: string; kind: CodeModeInteractionKind },
): Promise<string> {
  const id = newId();
  await kv.eval(
    OPEN,
    [interactionKey(id)],
    [
      input.chatId,
      input.userId,
      input.kind,
      String(CODE_MODE_INTERACTION_TIMEOUT_MS + EXPIRY_GRACE_MS),
    ],
  );
  return id;
}

/** The answer to a prompt, or `null` while it is unanswered (or closed or expired). */
export async function interactionResponse(
  kv: Kv,
  id: string,
): Promise<CodeModeInteractionResponse | null> {
  const stored = await kv.command("HGET", [interactionKey(id), "response"]);
  if (typeof stored !== "string") return null;
  return codeModeInteractionResponseSchema.parse(JSON.parse(stored));
}

/** Deletes a prompt once its answer was read or the program stopped waiting. Idempotent. */
export async function closeInteraction(kv: Kv, id: string): Promise<void> {
  await kv.delete(interactionKey(id));
}

/** The chat an open prompt of `userId` belongs to; `null` for missing, foreign and expired ones. */
export async function interactionChat(kv: Kv, id: string, userId: string): Promise<string | null> {
  const [chatId, owner] = (await kv.command("HMGET", [interactionKey(id), "chatId", "userId"])) as [
    string | null,
    string | null,
  ];
  return chatId !== null && owner === userId ? chatId : null;
}

export type AnswerOutcome = "ok" | "gone" | "answered" | "mismatch";

/** Records `response` for the user's open prompt. */
export async function recordInteractionAnswer(
  kv: Kv,
  id: string,
  userId: string,
  response: CodeModeInteractionResponse,
): Promise<AnswerOutcome> {
  return (await kv.eval(
    ANSWER,
    [interactionKey(id)],
    [userId, response.kind, JSON.stringify(response)],
  )) as AnswerOutcome;
}
