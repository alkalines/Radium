# Gateway Telemetry

Telemetry is opt-in request capture at the Radium Gateway. Every chat completion
that passes through `createCompletion` (`src/gateway/completions.ts`) — external
OpenAI-compatible calls and the Chatroom's in-process Gateway calls alike — can be
stored in Postgres with its full request, routing attempts, output, usage, and
session lineage. It is separate from [operational logging](../logging.md) and
analytics, and it is not an audit ledger.

Paths below are relative to `packages/server/`.

## Settings

`workspace_settings.telemetry` (owner-only, `telemetry.settings` / `telemetry.setSettings`; `retentionDays` is 1–3650, `null` clears it, omitting it keeps the stored value):

| Field           | Default | Effect                                                                                                                         |
| --------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `enabled`       | `false` | Nothing is captured while off. Disabling also clears the two recording flags.                                                  |
| `recordInputs`  | `false` | Seal message, system, tool, parameter and allowlisted-header content to the owner key; off keeps keyed fingerprints and sizes. |
| `recordOutputs` | `false` | Seal model output to the owner key; off keeps keyed fingerprints and sizes.                                                    |
| `retentionDays` | absent  | Delete requests older than this many days. Absent keeps requests until deleted.                                                |

Chatroom requests never record content: every chat is end-to-end encrypted, so
its model calls keep only fingerprints, timing and usage. Requests of chats the
owner cannot see (members' personal chats) are hidden from the owner's telemetry
views and exports (personal chats stay private even from owners).

Structured reasoning, including signatures and encrypted continuation state, is message content subject to these same recording controls. Encryption does not exempt it from privacy rules. Output assembly preserves custom-tool strings and separate interleaved calls; opaque-only reasoning output is retained without being rendered as visible reasoning.

Requests record requested and served service tiers separately, together with estimated, provider-reported and upstream inference costs when available. Usage includes cache reads, total cache writes and the known 1-hour write subset. OTLP exports these operational facts even when message-content privacy mode is enabled; content and opaque continuation payloads are omitted in that mode.

## Storage Model

Requests are decomposed into content-addressed pieces so an agent loop that
resends the same history, system prompt, and tools stores them once.

```mermaid
graph LR
  R[telemetry_requests] -->|input / output| N[telemetry_nodes]
  N -->|parent| N
  N -->|blob| B[telemetry_blobs]
  R -->|system / toolset / params / headers| B
  T[telemetry_toolset_tools] -->|toolset, tool| B
  R -->|session| S[telemetry_sessions]
```

- **Fingerprints.** RFC 8785 canonical JSON (`src/telemetry/canonical.ts`) is hashed with HMAC-SHA-256 under a per-workspace key derived by HKDF from `BETTER_AUTH_SECRET` (salt = workspace id, info `radium/v1/telemetry-hash`, `src/telemetry/hash.ts`). Equality and deduplication never cross workspaces. Blobs and node chains use separate hash domains; message-derived routing sessions use their own key (`radium/v1/routing-session`). Rotating `BETTER_AUTH_SECRET` starts new fingerprints.
- **Blobs** (`telemetry_blobs`, unique per `(workspace, hash)`): messages, system/developer messages, tool definitions, ordered toolsets, raw parameters and allowlisted headers. Recorded content and its descriptive metadata (roles, tool names, tool-call ids) are sealed together to the workspace owner public key of the current `workspaces.key_epoch`. Each capturing request generates one capsule; its descriptor (`sealed_epoch`, `sealed_request_id`, `sealed_capsule`) is stored with each sealed object, so deduplicated content survives deletion of the originating request. AAD: `contracts/telemetry/telemetry.ts`. Without an owner key, content is not stored (fingerprint and size only), never plaintext. A fingerprint-only blob is upgraded in place when a later request records its content.
- **Conversation tree** (`telemetry_nodes`): one immutable node per message
  position; `hash = H(workspace, parent hash, message hash)`. A request points at
  its last input node and its output node. Shared prefixes are stored once. A
  rollback, edit, or retry adds a sibling under the shared prefix; nothing is
  replaced, so every branch stays readable.
- **Sessions** (`telemetry_sessions`): keyed by the routing session
  (`src/gateway/routing/session.ts`): Chatroom chat, client session headers, body
  `session_id`/`prompt_cache_key`/`user`, else the first-turn message hash (kept
  stable across turns). Subagents record their parent session key.

### Lineage And Changes

Each request records how its conversation relates to earlier requests:

| Lineage     | Meaning                                                                                    |
| ----------- | ------------------------------------------------------------------------------------------ |
| `root`      | First request of a conversation                                                            |
| `continue`  | Extends a previous request's output (or input when it had no output)                       |
| `retry`     | Resends exactly a previous request's input (regenerate)                                    |
| `rewrite`   | Extends a previous input but replaces that request's stored output                         |
| `branch`    | Diverges at a message that already had a continuation (rollback, edit); both branches stay |
| `compacted` | Shares no stored prefix while the session already has requests                             |

`changes` compares the request with the previous request in its session and
records differing system instructions, toolset, params, and model. The UI shows
system-prompt text diffs, tool added/removed/changed/reordered lists, and
param key diffs.

## Capture Flow

1. `POST /api/openai/v1/chat/completions` (`src/gateway/http.ts`) reads the
   workspace's settings (one primary-key read) after authenticating the key and
   keeps the raw JSON body. Capture runs only when `enabled` is set and the key's
   **Telemetry** setting is not _Off_ (`api_keys.telemetry`, set in Gateway → API
   keys, or on the Worker's row for [Worker keys](../ACP/Agents.md#telemetry)).
   Direct calls are attributed to the workspace owner. Chatroom turns
   (`src/chats/turn.ts`) capture each model call of the turn, attributed to the
   chat and its sender, with both recording flags forced off; title generation is
   not captured.
2. `TelemetryCapture` (`src/telemetry/capture.ts`) starts in `createCompletion`
   before routing: it decomposes and canonicalizes the request and computes every
   blob and node fingerprint in memory, without touching the database. The
   request id is the Gateway response id (`gen-…`).
3. Every routing attempt (provider, credential, model, timing, outcome, status,
   error kind) is recorded in dispatch order; upstream error text stays in memory
   and is only stored sealed. The committed output is assembled from the stream or
   the JSON body; usage, timing and costs come from the settled generation.
4. `finish` runs on every exit (JSON response, configuration or routing error,
   stream end, stream error, client cancel) before the response is returned or the
   stream closes. It reads which blobs and nodes already exist, seals only the
   content that is new or upgrades a fingerprint, then `ingestRequest`
   (`src/telemetry/ingest.ts`) writes everything in **one transaction** with
   set-based statements: blob upserts, toolset membership (once per new toolset),
   the missing conversation suffix, the session, lineage and changes, the request
   row (idempotent by `(workspace, request_id)`), and the `telemetry:deliver` job
   when an enabled metadata-only destination exists. API key and chat attribution
   are re-checked against their rows in the same transaction. The capsule key is
   zeroed afterwards.

Capture failures log only fixed messages and never fail the client response.
Concurrent captures of the same history are safe: a request that loses a node
insert to a parallel one (or links a row the collector removed before it took its
shared lock, see below) fails its transaction and retries from the read, up to
three times.

## Reads

`telemetry.*` in `packages/server/src/telemetry/router.ts` (owner-only; members get
`FORBIDDEN`, everyone else `NOT_FOUND`): `settings`, `setSettings`, `listRequests`
and `listSessions` (keyset pagination on `(startedAt, id)`, filters applied in SQL so
pages are full), `getRequest`, `getRequestMessages` (one recursive query per page, with
a cursor that must lie on the request's own chain), `getSession` (timeline window,
branch lanes, parent and child sessions) and `getSummary` (counts, error rate, tokens,
median and 95th percentile duration and time to first token, top models, computed in
SQL). Requests and sessions tied to a chat the owner cannot see (`visibleIn`) are
filtered in SQL and read as missing everywhere, including the summary and a request's
lineage parent. Cost per request is `reportedCost ?? estimatedCost`. Blobs and the
request error cross the wire sealed (base64url `capsule` and `envelope`, see
`contracts/telemetry/telemetry.ts`); a blob without `sealed` is `redacted`. UI: Gateway →
Telemetry (`apps/web/src/components/gateway/telemetry-*`). A request page shows one
conversation in the order the model received it (tools, system instructions,
messages, output). Messages already sent in earlier requests fold into an
accordion, and each tool call shares a card with its result. A session page
draws its requests as a left-to-right Mermaid flowchart (rendered with the
`@streamdown/mermaid` plugin at its strict security level): clicking a request
opens it, and clicking a grouped run of unchanged requests expands it. It also
shows the latest request's conversation as "General messages". Sealed fields are opened locally (`apps/web/src/lib/crypto/telemetry.ts`) with verified owner-key grants, including historical epochs. Decrypted views live only in memory and are cleared on lock, sign-out and trust changes; failures never fall back to plaintext siblings. System, parameter and tool diffs use decrypted content in the browser.

## Retention And Deletion

`packages/server/src/telemetry/retention.ts` and `gc.ts`. Owners delete a request
(`telemetry.deleteRequest`) or a whole session (`telemetry.deleteSession`) in one
set-based statement each; a request of a chat the owner cannot see is `NOT_FOUND`.
The hourly task `telemetry:prune` applies each workspace's `retentionDays` with one
`DELETE` of the requests started before the cutoff, then removes sessions past the
cutoff that no longer have requests. Deleting a chat cascades its requests and
sessions.

Blobs and nodes are never deleted directly. Every request or session delete, retention
run and chat deletion enqueues the job `telemetry:gc` for the workspace in the same
transaction (`dedupeKey` per workspace, so a queued collection covers later deletes).
`collectGarbage` is a per-workspace mark and sweep in SQL under an advisory lock: live
nodes are the recursive ancestors of every request's input and output node; live blobs
are the blobs of all nodes, the request's system, toolset, parameter and header blobs,
and the tools of live toolsets. It deletes dead nodes, then dead toolsets' membership
rows, then dead blobs, in that order because the foreign keys are `NO ACTION`. The
daily task `telemetry:sweep` queues a collection for every workspace that holds blobs,
which covers deletions that cascade without a writer (account deletion).

## Export

`telemetry.destinations` (`src/telemetry/destinations-router.ts`, owner-only: `list`,
`create`, `update`, `delete`, `test`): at most 20 destinations per workspace,
`otlp` (OTLP/HTTP JSON to `<endpoint>/v1/traces`) or `webhook` (same payload to the
endpoint). New destinations are enabled and default to privacy mode (metadata only),
with session-stable sampling (0..1, decided per session key) and API-key
include/exclude filters (exclude wins; both validated against the workspace's keys).
Names are at most 80 characters. Header values are stored in Secret Store
(`workspace:{ws}:telemetry:{destination}`, name `headers`) and never returned; the
list only reports `hasHeaders`. On `update`, omitted headers are kept and `{}`
removes them. `test` sends a synthetic metadata-only span.

Delivery (`src/telemetry/export.ts`) posts with `redirect: "manual"` and a 10 s
timeout; errors record only `HTTP <status>`, a timeout or a generic failure, never
header values. `last_delivery_at`/`last_error` are written in one statement, at
most every 10 s for repeated successes, and the owner's list is told to refetch.

Metadata-only destinations are served by the `telemetry:deliver` job from the stored
row; it cannot open stored ciphertext. Turning privacy mode off explicitly
authorizes plaintext content delivery from the capturing request's memory after its
row is written, for each direction only when the request recorded it (never for
Chatroom requests). The response waits at most one second for it
(`CONTENT_EXPORT_WAIT_MS` in `src/telemetry/capture.ts`); a slower destination keeps
sending in the background, but nothing is persisted or queued, so a crash loses it
and it cannot be replayed from storage. The destination is a plaintext recipient by
owner choice. Both paths skip requests of chats the owner cannot see.

Spans use the OpenTelemetry GenAI semantic conventions
(`gen_ai.request.*`, `gen_ai.usage.*`, `gen_ai.conversation.id`,
`gen_ai.system_instructions`, `gen_ai.tool.definitions`, input/output messages)
plus `radium.*` attributes, one child span per routing attempt. The OpenRouter
`trace` body field (`trace_id`, `parent_span_id`, `trace_name`,
`generation_name`, custom keys) is honored.

Remote endpoints must use HTTPS; plain HTTP is accepted only for loopback.

## Legacy Traces

Phase 9 can seal `telemetry_traces`, `telemetry_spans` and `telemetry_payloads` in place, alongside modern telemetry rows. Existing native ciphertext and keyed fingerprints stay unchanged; only proven unkeyed fingerprints are rekeyed. Shared legacy blobs require audience-attribution proof, and mixed/unknown audiences remain custodial under the approved privacy fallback. [Rollout and verification](../deployment.md#e2ee-phase-9-rollout-approval-required).

The older `migrations:runTelemetryTraces` is a plaintext representation conversion, not the E2EE migration. It must not run on rows already carrying encrypted historical sidecars; its guard refuses them. Do not remove the legacy tables merely because the E2EE sealing job completed: schema narrowing is a separate approved deployment.

## Known Limitations

- Only OpenAI Chat Completions is captured, because it is the only implemented
  Gateway protocol.
- Captured output is the OpenAI-format assistant message assembled by the
  Gateway; when a client echoes it back in a different shape, lineage reports
  `rewrite` instead of `continue`.
- Legacy rows are not re-encrypted by this change. Owner-key loss makes new captured content unreadable without another grant/recovery path; metadata remains usable.
- Chatroom requests never record content, because every chat is end-to-end
  encrypted. Gateway capture seals content when configured and an owner key exists.

## Verification

```sh
bun run test
```
