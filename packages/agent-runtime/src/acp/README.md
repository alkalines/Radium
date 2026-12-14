# acp

Agent Client Protocol sessions: owner-signed agent definitions and the Worker-reported catalogue (including reported configurable providers, which offer the redirect form of the Gateway profile), chat-bound sessions and their command queue, permission/elicitation interactions, sequenced frame streaming with warm/cold recovery, and retention. ACP is sealed-only; the Worker's ACP host runs external agent processes and relays frames through the server.

## Start here

- **Entry router:** `router.ts` (`acpRouter` browser surface + `workerAcpRouter` machine surface, mounted by the host from `agent-runtime/acp/router` and nested in this package's `worker.*` assembly).
- **Policy:** `policy.ts` (`findAcpSession`, `machineChat`, `acpChatProcedure`).
- **Services:** `agents.ts`, `sessions.ts`, `agent-sessions.ts`, `commands.ts` (prompt/cancel/delete queue; `queueAcpDeletion` consumes the `chat.deleted` snapshot), `chat-port.ts` (the host adapter for chatroom's `AcpChatPort`), `chat-deleted.ts` (the `chat.deleted` outbox handler factory), `interactions.ts`, `lifecycle.ts`, `stream.ts` (sequenced frames — consumer side is `acpStream`, which parses the stream input/`lastEventId` and delegates replay to `live/follow.ts` `followLog`; producer side is `appendFrames`), `retention.ts` (`pruneAcp`).

## Allowed upstream imports

- **Allowed:** `chatroom/chats/*` (the extracted chatroom package's access API), `../workers/*`, `../usage/acp`, `../db/schema/*` (own fragments), `platform/e2ee/policy`, `platform/workspaces/procedures`, `platform/db`, `platform/ports`, `platform/trpc`, `platform/live`, `platform/jobs/enqueue`.
- **Ports, never imports:** the routable-model listing (`ctx.routableModelList` — gateway-owned, host-adapted in `http/services.ts`) and permission/elicitation notifications (`ctx.notifyBestEffort`, announced by job from `interactions.ts`/`lifecycle.ts`).

## Spec

- [ACP spec](../../../../openspec/specs/acp/spec.md); secondary [Chatroom spec](../../../../openspec/specs/chatroom/spec.md) and [Worker Backend spec](../../../../openspec/specs/worker-backend/spec.md).

## Tests

- **Primary:** `acp.test.ts` (browser and machine routers exercised through the app router, frames via `stream.ts`; stays with the server suites in `packages/server/src/acp/` as a host-composition test).

## Start here, not there

- Start in `router.ts` + `policy.ts`, then `commands.ts` for queue bugs and `stream.ts` for frame/resume bugs; do not start in `agent-sessions.ts` — it is the largest service and usually the second hop, not the entry.
- Do not add a plaintext/unkeyed ACP path; ACP sessions exist only for sealed chats.
