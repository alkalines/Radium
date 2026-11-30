# 14 Backend rewrite: Convex → Nitro, Hono, Drizzle, Postgres, Valkey

Status: **planned, not started.** Branch `refactor/new-backend`. Target release: 1.0.

This is a fresh plan. The earlier attempt (branch `refactor/abandon-convex`, its tRPC/Electric design and any `Backend_Migration` doc) is **not** a base: do not copy its code or schema. [Backend pre-rewrite report](../Backend_Pre_Rewrite_Report.md) is a month-old inventory; the inventory below supersedes it where they differ.

## Why

- Self-hosting: Convex is a second runtime (local backend binary, admin key, function push, `3210`/`3211` origins, `scripts/convex-ready.ts`) that homelab operators must run and upgrade.
- I/O: live features are built by writing rows so subscribers see them. ACP writes `chat_frames` at 2–4 inserts/s per warm session plus `acp_streams` counters, `chat_viewers` heartbeats every 60 s per Tab and two minutely/5-minute crons to clean them up. `routing.pick`/`reportResult` write per upstream attempt. None of that needs to be durable database state.
- Scale: no pub/sub between peers, ~60 `runAfter(0)` continuation chains exist only to stay under Convex transaction limits, 1 MiB document limit shaped blob splitting.

## Decisions

| Topic                             | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| HTTP server                       | New `packages/server`: Nitro v3 (`nitro` already used by `apps/web`) with a Hono app as the server entry.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| API                               | **tRPC v11 is the one API for every first-party client**: web, Worker, the planned Expo/watch apps, the admin dashboard and operator CLIs. Mounted in Hono (`@hono/trpc-server`); web uses `@trpc/tanstack-react-query`; Worker and CLIs use the vanilla client. Queries and mutations go over HTTP (`httpBatchLink`); subscriptions go over one WebSocket per client (see Live data). The only non-tRPC routes are ones whose shape is fixed outside Radium: the OpenAI-compatible Gateway (`/api/openai/v1/*`, plain Hono routes speaking the OpenAI wire format for third-party clients), the AI SDK chat protocol (`POST /api/chat`, `GET /api/chat/:id/stream`, consumed by `useChat`'s `DefaultChatTransport`), the Better Auth handler (`/api/auth/*`, its client SDK and OPAQUE plugin) and file downloads (`GET /api/files/:id`, because `<img>`/download links need a URL and tRPC outputs are JSON). Everything else, including chat stop, Worker challenge/complete auth and file uploads (tRPC `FormData` input), is a procedure. No Convex function has callers outside this repository, so nothing needs a compatibility route. |
| Database                          | Postgres via Drizzle ORM + drizzle-kit migrations.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Cache / ephemeral state / fan-out | Valkey.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Live data                         | **Chat generations:** the AI SDK's standard [resumable streams](https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-resume-streams) (`resume: true` + [`resumable-stream`](https://github.com/vercel/resumable-stream) on Valkey). **Everything else live:** tRPC subscriptions over one Valkey-backed append log (`src/live/`), resumable with `tracked(offset)` + `lastEventId`, for the per-user invalidation feed, the per-Worker downlink and ACP frames. Subscription transport: **one WebSocket per browser Tab or Worker** (`wsLink`, all subscriptions multiplexed on it, like Convex's single socket) on Bun/Node; the same procedures over SSE (`httpSubscriptionLink`) only on edge presets that cannot hold WebSockets. No Durable Streams, no Electric sync, no Cloudflare Durable Objects; see [Live layer](#live-layer) for why.                                                                                                                                                                                                                                                                                                         |
| Topology                          | Separate server process; web (TanStack Start) and server ship together in one image/compose and share **one origin**: the web app forwards every `/api/*` HTTP request to the server (catch-all route `apps/web/src/app/api/$.ts`) and relays `/api/ws` WebSocket upgrades (Nitro route `apps/web/src/server/api-ws.ts`), so the browser never talks to another origin, with or without a reverse proxy, in development too. A reverse proxy (Caddy in compose) may route `/api/*` straight to the server to skip that hop. Better Auth cookies are first-party and no CORS/`VITE_*_URL` origin config is needed. Gateway clients may also call the server directly. |
| Runtimes                          | Bun is the reference self-host runtime (Bun.SQL, Bun.redis). Node and edge presets (Cloudflare, Vercel) must stay possible: domain code talks to small ports (below), never to `Bun.*` directly.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| File storage                      | One API for every backend: Nitro's built-in storage layer ([unstorage](https://unstorage.unjs.io)), `useStorage("blobs")`, with the driver picked by configuration: `fs` (default, a compose volume) or `s3` (any S3-compatible store: AWS, R2, MinIO, Garage; fetch-based, so it also runs on edge). Domain code never knows which one is mounted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Existing deployments              | One-shot importer from `convex export` into Postgres before 1.0. Legacy pre-workspace and pre-E2EE data must be fully migrated **on Convex** first; the new schema does not carry it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Admin dashboard                   | Last task (T14).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

## Hard invariants found in the current code

1. **IDs are bound into ciphertext.** E2EE AAD includes Convex document IDs and Better Auth user IDs: `notificationAad(userId, workspace, notification._id)` (`apps/web/src/lib/crypto/notification-content.ts`), `{ workspace, table, parent: e2eeId, record: fileId, … }` (`chat-content.ts`), `pairingAad(workspaceId, ownerId, pairingId)` (`workers.ts`), `workerTaskAad({ workspaceId, chatId, requestId })` (`backend/src/worker/chat-tools.ts`), `deviceAad(userId, keyId)` (`key-manager.ts`), trust stores keyed by `userId`. Worker signatures (`binding`, `sessionProof`, signed commands) bind the same IDs. Therefore: **primary keys are `text`; imported rows keep their Convex `_id` and Better Auth `id` verbatim; new rows get UUIDv7 strings.** No old→new ID remapping. The `table` strings inside AAD (`"aisdk_chats"`, `"chat_messages"`, …) are protocol constants and stay even if a Postgres table is renamed.
2. **Secret Store format is portable and must be preserved byte-for-byte.** AES-256-GCM per-secret DEK wrapped by `SECRET_STORE_KEYS` KEK versions; AAD binds `["value", namespace, name]` and `["dek", namespace, name, keyVersion]`. Port the scheme (WebCrypto) to a `secrets` table and copy rows verbatim; keep namespace strings (`workspace:{ws}:provider:{p}`, `…:tools`, `…:mcp:{id}`, `…:telemetry:{dest}`, `e2ee:custody`) unchanged.
3. **`OPAQUE_SERVER_SETUP` never rotates**; `account.registrationRecord` etc. copy verbatim.
4. **Worker revocation is immediate**: every Worker call re-reads workspace archive state, key and `identityEpoch` (`backend/src/worker/machine.ts`). Keep that (cacheable only with explicit invalidation on revoke).
5. **Serialized decisions** that relied on Convex OCC need explicit SQL: ACP `claimCommand` (`UPDATE … WHERE status = 'pending' RETURNING`), `worker_tasks` unique `(workspace, worker, requestId)`, revision-checked transitions, `.unique()` lookups → unique indexes, `assertLegacyWritesAllowed` disappears with the cutover tables.
6. **`runAfter` is transactional in Convex.** Anything enqueued from a mutation must go through an outbox row written in the same Postgres transaction, never fire-and-forget after commit.
7. Privacy contract is unchanged: personal chats private even from owners, telemetry owner-only and filtered, write-only credentials (`AGENTS.md`, `Radium_Gateway/Ownership.md`).

## Target architecture

```mermaid
flowchart LR
  Browser -->|same origin| Proxy[Reverse proxy]
  Proxy --> Web[apps/web TanStack Start on Nitro]
  Proxy -->|"/api/* HTTP + WebSocket"| Server
  GatewayClient[Gateway API clients] -->|"OpenAI-compatible HTTP"| Server
  Worker[packages/worker] -->|"tRPC: HTTP calls + one WebSocket"| Server
  subgraph Server[packages/server: Nitro + Hono]
    Auth[Better Auth + OPAQUE]
    TRPC[tRPC routers]
    GW[Gateway routes]
    Files[File download route]
    Jobs[Outbox runner + scheduled tasks]
  end
  Server --> PG[(Postgres: system of record)]
  Server --> VK[(Valkey: live log, rate limits, routing state, fan-out)]
  Server --> Blob[(Blob store via unstorage: fs or S3-compatible)]
```

### What replaces each Convex feature

| Convex today                                                                                                                                                                             | Replacement                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema.ts` (82 tables, ~185 indexes, no search/vector indexes)                                                                                                                          | Drizzle schema in `packages/server`; nested objects/arrays → `jsonb`, `v.bytes()` → `bytea`, `_creationTime` → `created_at`.                                                                                                                                                                                                                                                                                                                                                                            |
| Queries/mutations/actions (~300 registrations) and `workspaceQuery`/`ownedWorkspaceQuery`/`workerQuery` builders                                                                         | tRPC procedures with `sessionProcedure`, `workspaceProcedure`, `ownedWorkspaceProcedure`, `workerProcedure` middleware injecting the same `ctx.identity`/`ctx.workspace`/`ctx.worker`.                                                                                                                                                                                                                                                                                                                  |
| `convex/values` validators shared with web (76+ `src/` files)                                                                                                                            | zod schemas in shared contract modules; Convex-free.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Reactive `useQuery(convexQuery(...))` (~85 sites)                                                                                                                                        | TanStack Query via tRPC plus one per-user **invalidation subscription**: writes append `{ keys }` to the user's log, the client invalidates matching tRPC query keys. `tracked(offset)` resume means no missed invalidations after reconnect. It shares the Tab's single WebSocket with every other subscription.                                                                                                                                                                                       |
| ACP `chat_frames` + `acp_streams` + `chat_viewers` + warm/cold crons                                                                                                                     | Worker `acp.appendFrames` mutation writes to the live log; viewers use the `acp.frames` subscription. The Worker's `epoch`/`seq`/duplicate-retry contract is kept and checked atomically in Valkey (Lua) instead of `acp_streams` rows. Viewers are just subscribers; no heartbeats. Lifecycle (`acp_sessions`, turn usage) stays in Postgres at turn boundaries.                                                                                                                                       |
| `POST /api/aisdk/chat` (one Tab gets the stream, saved at end)                                                                                                                           | AI SDK resumable streams: `POST /api/chat` keeps today's handler shape (`streamText` → UI message stream through the Gateway pipeline) and hands the SSE stream to `resumable-stream`; any Tab/device attaches with `GET /api/chat/:id/stream`. Generation no longer dies with the sender's request; stop is an explicit `chat.stop` mutation. Final messages persist once at the end. Supersedes the [Live Sessions proposal](../Radium_Chatroom/Live_Sessions.md). See [Chat streams](#chat-streams). |
| Worker `ConvexClient` WebSocket subscriptions (`workers.current`, `worker_tasks.assigned`, ACP `assignedCommands`, `warmSessions`, `answeredInteractions`, `gatewayState`, trust roster) | tRPC procedures for calls; one per-Worker **downlink subscription** (`worker.downlink`, resumable by offset) carrying change notices and command envelopes, on the Worker's single WebSocket. The Worker JWT goes in tRPC `connectionParams`; a refreshed token reconnects the socket.                                                                                                                                                                                                                  |
| `ctx.scheduler.runAfter` (~60 sites)                                                                                                                                                     | `jobs` outbox table written in the caller's transaction; runner claims with `FOR UPDATE SKIP LOCKED`, retries with backoff. Many continuation chains (`continueMemberRemoval`, `clearColdChat`, telemetry GC pages) collapse into single SQL statements.                                                                                                                                                                                                                                                |
| `crons.ts` (13 interval jobs)                                                                                                                                                            | Nitro `scheduledTasks` (croner on Bun/Node, Cron Triggers on Cloudflare, Vercel Cron). Several crons disappear (`acp.coolSessions`, viewer cleanup) or become Valkey TTLs (`workers.pruneChallenges`, `routing.prune`).                                                                                                                                                                                                                                                                                 |
| File Storage (`chat_files`, large telemetry blobs, legacy storage)                                                                                                                       | unstorage `blobs` mount (see Decisions). Uploads through a tRPC `FormData` mutation (20 MiB cap), downloads through the authorized `GET /api/files/:id` route, replacing Convex's unauthenticated `getUrl` URLs.                                                                                                                                                                                                                                                                                        |
| `@convex-dev/rate-limiter` (6 limiters)                                                                                                                                                  | Valkey token bucket / fixed window with the same parameters; Better Auth `rateLimit` → Valkey `secondaryStorage`.                                                                                                                                                                                                                                                                                                                                                                                       |
| `convex-secret-store`                                                                                                                                                                    | `secrets` (+ `secret_events`) table with the ported scheme (invariant 2).                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Better Auth Convex adapter + `convex()` JWT plugin + `auth.config.ts`                                                                                                                    | Better Auth Drizzle adapter, cookie sessions on the shared origin; `convex()` plugin and `jwks` table removed. Worker JWTs verified directly with `jose` against `WORKER_AUTH_JWKS`.                                                                                                                                                                                                                                                                                                                    |
| `workerIdentity` component (`packages/worker-component`)                                                                                                                                 | Three ordinary tables in the server schema; package deleted.                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `logging` component                                                                                                                                                                      | One `log_events` table.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `@convex-dev/migrations`, `e2ee_migration*`                                                                                                                                              | drizzle-kit migrations; Convex-era backfills run on Convex before export (see T11).                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `"use node"` actions (`web-push`, migration crypto)                                                                                                                                      | Normal server code on Bun/Node; edge needs a WebCrypto Web Push implementation.                                                                                                                                                                                                                                                                                                                                                                                                                         |

### Runtime ports

Domain code depends only on these; each has a Bun adapter first, Node in the same task where cheap, edge in T13.

| Port                                                            | Bun                                                                                       | Node                       | Edge (later)                     |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | -------------------------- | -------------------------------- |
| `db` (Drizzle instance)                                         | `drizzle-orm/bun-sql`                                                                     | `drizzle-orm/postgres-js`  | Hyperdrive/Neon driver           |
| `kv` (get/set/TTL, INCR, Lua for limiters and live-log appends) | `Bun.redis`                                                                               | `ioredis`                  | TCP socket client or HTTP Redis  |
| `bus` (publish/subscribe wake-ups for live subscriptions)       | `Bun.redis` duplicate connection                                                          | `ioredis`                  | polling fallback                 |
| `blobs`                                                         | unstorage `fs` / `s3`                                                                     | unstorage `fs` / `s3`      | unstorage `s3` (R2)              |
| `jobs` runner                                                   | in-process poller                                                                         | in-process poller          | scheduled drain + `waitUntil`    |
| Subscription transport                                          | WebSocket (Nitro/crossws)                                                                 | WebSocket (Nitro/crossws)  | SSE                              |
| `resumable-stream` pub/sub                                      | `resumable-stream/generic` with a small `Publisher`/`Subscriber` adapter over `Bun.redis` | `resumable-stream/ioredis` | TCP socket client; verify in T13 |

Do not add a generic repository layer on top of Drizzle; the port is the Drizzle instance.

## Live layer

### Why tRPC subscriptions and not Durable Streams

Both give ordered, offset-resumable streams. Durable Streams' extra value is CDN-cacheable catch-up reads, clients in many languages, a conformance suite and a ready AI SDK transport: features for public, high fan-out or third-party consumers. Radium's consumers are its own authenticated clients on a self-hosted server, and we would have to write the Durable Streams server ourselves anyway (the official TypeScript server is development-only; production is a Caddy plugin). Using it would add a second protocol, a second auth path and a second client stack next to tRPC. tRPC subscriptions reuse the procedure middleware (session, workspace, Worker auth), are typed end to end, and `tracked()` + `lastEventId` provide the same resume-from-offset behavior once the server keeps a log. Chat generations don't need either: the AI SDK already ships a standard resumable path (below). What remains to build is producer deduplication for ACP frames, which is the `epoch`/`seq` check that already exists.

### Why one WebSocket and not SSE

An SSE subscription keeps one HTTP request open for as long as it lives. Over HTTP/1.1 a browser allows only 6 open connections per origin, **shared by all Tabs**; once long-lived streams take them, normal queries and mutations queue behind them and the app looks frozen. HTTP/2 removes the limit, but browsers only speak HTTP/2 over HTTPS, and a homelab install on `http://192.168.x.x` is plain HTTP. WebSockets do not count toward that limit, and tRPC's `wsLink` multiplexes every subscription of a client over one socket, the same shape as Convex today. The server code does not change between transports: a subscription procedure is an async generator that tRPC serves over WebSocket or SSE, so edge presets switch the client link, not the routers.

Queries and mutations stay on HTTP: they are short (they don't hold a connection), they work for SSR prefetch and `FormData` uploads, and per-request auth stays simple.

### Design

- **Log.** One Valkey stream per topic (`user:{id}`, `worker:{id}`, `acp:{chat}:{epoch}`). The entry ID is the offset and the `tracked()` event ID. Appends go through Lua so idempotency checks and closing are atomic. Length is capped per topic.
- **Fan-out.** One shared `bus` subscriber connection per server process wakes local subscribers, which then read the new entries (`XRANGE` from their offset). There is no blocking Valkey connection per client.
- **Subscriptions.** Each subscription authorizes through the normal procedure middleware, replays entries after `lastEventId`, then tails. A subscription can be ended by the server at any time (deploys, edge time limits); the client reconnects with its last ID and loses nothing that is still in the log.
- **WebSocket server.** Nitro's WebSocket support (crossws) owns the socket; tRPC's `getWSConnectionHandler` serves the router on it through a small shim implementing tRPC's `WSClient` interface (`readyState`, `send`, `close`, `on('message'|'close')`). Off-the-shelf Bun adapters (`trpc-bun-adapter`, `trpc-bun`) take over `Bun.serve` and conflict with Nitro owning the server, so they don't fit. Browser sockets authenticate from the session cookie on the upgrade request; sign-out and session revocation close the user's sockets through the `bus`. Hidden Tabs keep their socket but unsubscribe from session streams.

### Chat streams

Chat generations follow the AI SDK's documented resumable-stream setup instead of a custom tRPC transport: `useChat({ resume: true })` with `DefaultChatTransport`, and `resumable-stream` on the server. That library costs one `INCR` + `SUBSCRIBE` per generation when nobody reconnects; chunks are only published to Valkey when a second reader asks for them. The producer keeps the replay buffer in its own memory, so resume works for as long as the generating server process is alive.

1. `POST /api/chat` checks there is no active stream for the chat (`409` otherwise), saves the user message, runs `streamText` with a server-side `AbortController` (not the request's signal) and, in `consumeSseStream`, creates the resumable stream and records `active_stream_id` on the chat. A per-stream heartbeat key in Valkey marks the producer as alive.
2. Other Tabs and devices learn a stream started from the invalidation feed and call `resumeStream()`; reloads resume on mount. Both hit `GET /api/chat/:id/stream`, which authorizes chat access, then returns the full replay (`DefaultChatTransport` treats it as a replay and rebuilds the message without duplicates).
3. On finish, stop or failure, in this order: persist the final messages and clear `active_stream_id` in one Postgres transaction → let the stream end → publish an invalidation for the chat.
4. `GET /api/chat/:id/stream` returns `204` when `active_stream_id` is empty **or** `resumable-stream` reports the stream already done. Because step 3 persists before the stream ends, a `204` always means "the reply is saved".
5. The client transport is `DefaultChatTransport` with `reconnectToStream` extended to refetch the chat's messages when it gets `204`, and the same refetch runs when a stream ends. Live content stays on screen until the refetch resolves, so the reply never blanks out. This covers the race of loading a chat while its run is finishing.
6. `chat.stop` (tRPC mutation) publishes an abort over the `bus` to the process that owns the generation; that process persists the partial reply through step 3. `useChat`'s own `stop()` only drops the connection, per the AI SDK docs.
7. A scheduled task clears `active_stream_id` and records `Interrupted` for streams whose heartbeat expired (server crash or redeploy mid-generation). Today nothing reaps a run that dies before `onEnd`.

ACP frames are produced by the Worker, not by a server-side `streamText`, so they stay on the live log: the Worker appends with `epoch`/`seq`, viewers subscribe through tRPC, and turn boundaries end with a terminal event. Their retention follows the current warm/cold rules in [ACP transport](../ACP/Transport.md), as TTLs instead of crons.

## Package layout

- `packages/server` (new): `nitro.config.ts`, `server.ts` (Hono entry), `src/<domain>/` (router, policy, persistence together, per `AGENTS.md`), `src/db/schema/*.ts`, `drizzle/` migrations, `src/ports/`, `src/live/` (log, bus fan-out, subscription helper), `tasks/`.
- `packages/contracts`: zod schemas, shared types and pure domain helpers the web and Worker import today from `backend/src/*` (94 web files). No database or runtime code. The current empty leftover directories `packages/contracts` and `packages/server` (untracked `node_modules`/`.output` only) are replaced.
- `packages/backend` and `packages/worker-component`: frozen reference during the rewrite, deleted at cutover.
- `packages/crypto`: unchanged (already runtime-neutral).

## Tasks

The rewrite is split into large tasks (T1–T14), each made of small tasks. A small task is one session or PR: it leaves the repository building and its tests passing. A large task is done when its **Done when** checks pass. Tick boxes as small tasks land.

### Port behavior, rewrite the code

`packages/backend` is the behavioral reference (policies, protocol contracts, tests), not code to transliterate. Much of it is generic workaround for Convex limits; rewrite it where Postgres/Valkey/tRPC allow something faster or simpler, and record the reason in the PR. Known targets:

| Convex-shaped code                                                                                                                       | Rewrite direction                                                                                                                                                              |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `runAfter(0)` self-rescheduling pagination (`continueMemberRemoval`, `acp/retention.ts`, `telemetryRetention.ts`, `deleteSessionPages`)  | Set-based `DELETE … WHERE` / `ON DELETE CASCADE`; batched only where lock time requires it.                                                                                    |
| Workspace context loaded per function (`helpers.ts` builders re-reading workspace + settings)                                            | One joined read in `workspaceProcedure` per request; request-scoped, never cross-request cached without invalidation.                                                          |
| `recordCompletion` (~6 reads, 1–3 writes) and `routing.pick`/`reportResult` writes per attempt                                           | One `INSERT … SELECT`/CTE per completion; routing cursors, session affinity and cooldowns as Valkey keys with TTL, atomic Lua.                                                 |
| Telemetry capture (`deepestExistingPrefix`, `existingBlobs`, batched `ingestBlobs`/`ingestNodes` mutations sized for transaction limits) | One transaction with `INSERT … ON CONFLICT DO NOTHING` over arrays; blob reverse-lookup indexes replaced by FKs/refcounts so GC is a query, not a scan queue (`telemetry_gc`). |
| 1 MiB document workarounds (blob splitting, `batchSize: 5`, epoch rollover at 1 MiB)                                                     | Removed where the limit was the only reason; size caps that protect clients stay.                                                                                              |
| List queries fetching then filtering in JS, N+1 reads in list views (`ListChats`, telemetry lists)                                       | Joins and keyset pagination on indexed columns.                                                                                                                                |
| Reactive queries returning whole documents so subscriptions re-run                                                                       | Narrow tRPC outputs; invalidation by key, not by row change.                                                                                                                   |
| Convex `v` validators duplicated as TS unions (`workspaces/provider.ts` vs `types/ai_provider.ts`)                                       | One zod schema, type inferred.                                                                                                                                                 |

Hot paths (Gateway completion, chat turn, Worker calls, live layer) get a micro-benchmark against compose services when rewritten; numbers go in the PR. tRPC routers are split per domain and procedures declare output schemas, keeping client type-checking fast at ~300 procedures.

### Order

```mermaid
flowchart LR
  T1[T1 Foundation] --> T2[T2 Platform]
  T2 --> T3[T3 Live layer]
  T3 --> T4[T4 Workspaces]
  T4 --> T5[T5 Gateway]
  T4 --> T7[T7 E2EE]
  T5 --> T6[T6 Chatroom]
  T7 --> T6
  T7 --> T8[T8 Worker]
  T8 --> T9[T9 ACP]
  T5 --> T10[T10 Telemetry, notifications, usage]
  T7 --> T10
  T6 --> T11[T11 Importer]
  T9 --> T11
  T10 --> T11
  T11 --> T12[T12 Cutover]
  T12 --> T13[T13 Edge presets]
  T12 --> T14[T14 Admin dashboard]
```

T5 and T7 can run in parallel sessions after T4, one owner per domain; T8–T9 and T10 can likewise run in parallel once T7 is done.

### T1 Foundation

- [x] **T1.1 Server scaffold.** `packages/server` with Nitro (`bun` preset), Hono entry, env schema, health route.
- [x] **T1.2 tRPC core.** Root router, context, error formatting, `AppRouter` type exported for `import type` by every client.
- [x] **T1.3 Ports.** `db`, `kv`, `bus`, `jobs` with Bun and Node adapters; Drizzle config and first empty migration.
- [x] **T1.4 Dev services.** Compose with Postgres + Valkey for development and tests.
- [x] **T1.5 Routing.** Web forwards `/api/*` (HTTP via a TanStack Start route, WebSocket via a Nitro relay route); Caddy entry proxy routes `/api/*` + WebSocket upgrades straight to the server.
- [x] **T1.6 WebSocket bridge.** crossws ↔ tRPC `getWSConnectionHandler` shim; web and Bun clients with `httpBatchLink` + `wsLink`.
- [x] **T1.7 Scripts.** Root `dev` script without Convex ordering. CI deliberately skipped: checks are to run at release time, after the Docker rework (T12).

**Done when:** the server boots on Bun and Node against compose services; a typed tRPC query works from web (through the proxy) and from a Bun script; a test subscription works over the WebSocket through the proxy.

**T1 notes (implemented):**

- Layout: `packages/server/server.ts` (Hono via `src/http/app.ts`: `GET /api/health`, tRPC Fetch adapter at `/api/trpc`), `src/http/ws.ts` (Nitro route `/api/ws`, crossws hooks from `src/trpc/ws-bridge.ts`), `src/http/lifecycle.ts` (env validation at boot, ports closed on Nitro `close`), `src/ports/` (`bun.ts`, `node.ts`, runtime picked by `process.versions.bun`, not by build preset), `src/system/router.ts` (`system.health`, `system.ticks` transport probe), `drizzle/` (empty `init` migration). Clients import `AppRouter` from `server/trpc`. Pinned: `nitro` 3.0.261103-rc, `drizzle-orm`/`drizzle-kit` 1.0.0-rc.6.
- tRPC is mounted with its own Fetch adapter, not `@hono/trpc-server` (its options are typed against `AnyRouter` and lose the context type). No data transformer: outputs are plain JSON.
- `/api/ws` refuses browser upgrades whose `Origin` host differs from `X-Forwarded-Host` (else `Host`): cookies ride on cross-site upgrades, and browsers cannot set `X-Forwarded-Host` on a handshake. Caddy, the web `/api` route and the web WebSocket relay all set it. Built server: `403`. Under `nitro dev` the socket is accepted by Nitro's dev proxy first and closed with `1011` before any call is served.
- `/api` forwarding lives in the web app, not in Vite's dev proxy: Nitro's Vite plugin answers requests before Vite's proxy, and the same code then serves dev and `vite:start` alike. `src/lib/server-proxy.ts` streams bodies both ways, strips hop-by-hop headers and replaces client-sent `X-Forwarded-*`. The relay forwards only `origin`, `cookie` and `user-agent` (crossws forwards none by default). The more specific `/api/auth/*` and `/api/backend/*` routes still proxy to Convex until T2/T5 replace them.
- `bun run dev` no longer starts Convex, so web SSR fails (`getToken()` calls the Convex site) until T2 replaces auth; `scripts/convex-ready.ts` and `predev` are removed. The Convex backend runs manually (`bun run --cwd packages/backend dev`), its tests via `bun run test:backend`.
- Web: `nitro` is pinned to the server's version (`3.0.261103-rc`, one crossws across the repo) and builds with the `bun` preset, which every start script and image already uses (with WebSockets on, `node_server` loads crossws's Node adapter, which refuses Bun).
- Verified: `bun run --cwd packages/server typecheck`; `bun run --cwd packages/server test` (25 tests: both port adapters against real Postgres/Valkey, cross-adapter bus, migrations, job runner, health, HTTP batch, WebSocket bridge incl. `lastEventId` resume, `connectionParams`, abort on close, Origin check); `bun run smoke` against the Bun build, the Node build (`node`), the dev server, Caddy `:8080` (`compose.dev.yml --profile proxy`), and the web app on `:3000` both under `vite dev` and as the built `vite:start` output (forwarding `/api` and relaying `/api/ws`). Browser (Chromium): `apps/web/src/lib/trpc.ts` loaded through Vite on `:3000` ran `system.health` over HTTP and `system.ticks` over the Tab socket; a page on `:8080` opening `:3000/api/ws` was refused (`1011`). The app shell itself was not rendered (needs auth, T2).

### T2 Platform

- [x] **T2.1 Better Auth.** Better Auth 1.7.x with the Drizzle adapter, cookie sessions, Valkey secondary storage, trusted client-IP handling from `src/e2ee/auth-ingress.ts`.
- [x] **T2.2 OPAQUE.** `@alkalines/better-auth-opaque` 0.2.2 wired with its hooks. It already avoids relying on transactions (task 13, decision 2) and wraps its own writes in one when the adapter supports it, which Drizzle does. Add a Drizzle/Postgres test target to the plugin repository next to `test:convex` (done there: `test:drizzle`, Postgres + Valkey on Node and Bun).
- [x] **T2.3 Procedures.** `sessionProcedure`, `workspaceProcedure`, `ownedWorkspaceProcedure` (one joined workspace + settings read per request).
- [x] **T2.4 Secret Store.** `secrets` + `secret_events` tables with the ported envelope scheme (invariant 2), key rotation.
- [x] **T2.5 Rate limiters.** Valkey token bucket / fixed window with the 6 current configurations, as tRPC middleware.
- [x] **T2.6 Jobs.** `jobs` outbox (same-transaction enqueue, `SKIP LOCKED` runner, backoff) and Nitro scheduled tasks.
- [x] **T2.7 Blobs.** unstorage `blobs` mount with `fs` and `s3` drivers, `FormData` upload procedure, authorized `GET /api/files/:id`.
- [x] **T2.8 Logging.** `log_events` table and the rate-limited ingest procedure.

**Done when:** OPAQUE and classic legacy sign-up/sign-in work end to end in the browser; Secret Store round-trips rows encrypted by the Convex component format (fixture); the same upload/download test passes on `fs` and on an S3-compatible store.

**T2 notes (implemented):**

- Status of **Done when**: Secret Store fixture and the `fs`/`s3` (RustFS) upload/download suite pass. Browser sign-up/sign-in is **not verified yet** (deferred until the web shell works again). Classic legacy routing works at the API level: plugin 0.2.1+ implements `signIn.revealClassicCredential`, so OPAQUE sign-in answers `CLASSIC_CREDENTIAL` for a classic-only account, which then signs in through `/sign-in/email` and attaches (tested). Convex's 0.2.0 silently ignored that option, so the hint never worked there.
- Layout added: `src/auth/` (Better Auth options, ingress, session reads, operator reset link `bun run auth:reset-link <email>`, transaction sharing), `src/e2ee/` (OPAQUE payload hooks + `e2ee.myKeyStatus`), `src/workspaces/` (`access.ts` one-statement access read, `procedures.ts`), `src/secrets/`, `src/rate-limit/`, `src/jobs/` + `tasks/jobs/prune.ts`, `src/files/`, `src/logging/`, `src/http/services.ts` (env + ports + auth + Secret Store, created once, fails boot on an invalid OPAQUE setup or `SECRET_STORE_KEYS`), `src/http/client-address.ts`. Shared zod contracts live in `packages/contracts` (`contracts/<path>`). One migration (`drizzle/*_platform`) holds every T2 table, including `workspaces`/`workspace_members`/`workspace_settings` (T4.1 now only adds projects and preferences).
- Better Auth: `better-auth/minimal`, Drizzle adapter with `transaction: true`, ids from `newId()`. Valkey `secondaryStorage` (`auth:` prefix) also backs Better Auth's rate limits; sessions and verification rows are additionally stored in Postgres (`storeSessionInDatabase`, `verification.storeInDatabase`), so a Valkey flush neither signs users out (reads fall back to Postgres) nor revives revoked reset links. `src/db/schema/auth.ts` is generated by `bun run auth:schema` (never hand-edit). Better Auth's generated tables use `timestamp` without time zone; Drizzle reads/writes them as UTC (probed with `TZ=America/Sao_Paulo`).
- OPAQUE hooks run inside the plugin's own sign-up transaction (`src/auth/transaction.ts` publishes it), because hook writes on another connection could not see the uncommitted `user` row and would not roll back with a failed sign-up. Commit/activate lock the user row; one active identity per user is a partial unique index. Tests use the production `rfc-recommended` profile (~2 s and ~2 GB per derivation).
- Client address: srvx exposes the socket peer as `request.ip` on Bun and Node (Nitro sets no `trustProxy`). The web `/api` forwarder, the web WebSocket relay and Caddy name the client in `X-Radium-Proxy-Client-Ip` next to `AUTH_PROXY_SECRET`; the server trusts it only with that secret.
- `workspaceProcedure` / `ownedWorkspaceProcedure`: `NOT_FOUND` for missing, archived or foreign workspaces (as Convex); members on owner-only procedures get `FORBIDDEN` (Convex answered "not found"; members already know the workspace exists). No settings writer yet: T4 writes settings with one `INSERT … ON CONFLICT` on `ownedWorkspaceProcedure`. `workspace_settings.mcp_server_ids` is a plain `text[]` until T6.3 replaces it with a join table to `mcp_servers`.
- Secret Store: `put`/`get`/`remove` + rotation (`bun run secrets:rotate`); every method takes the Drizzle handle so writes join the caller's transaction. Not ported: expiry, listing, events queries. Legacy namespaces (`provider:`, `balance:…:tools`, `mcp:`) are dropped; the importer must refuse or skip such rows. Column mapping for T11 is in the SecretStore and Workspaces PR notes.
- Rate limits: one Lua script per kind; token bucket time from Valkey `TIME`; rejected takes consume nothing. `logging.ingest` over its limit now throws `TOO_MANY_REQUESTS` (Convex returned `false`).
- Jobs: `enqueue(tx, …)` inside the caller's transaction, then `wakeJobRunners(bus)` after commit (Valkey bus, not `NOTIFY`: Bun.SQL has no `LISTEN`; a missed wake costs at most the 5 s poll). Claims are leases (`FOR UPDATE SKIP LOCKED`, 5 min, no renewal); handlers must be idempotent. Nitro tasks need `experimental.tasks` and `scanDirs: ["."]`; a new cron is one `tasks/<group>/<name>.ts` plus one `scheduledTasks` entry.
- Blobs: `Ports.blobs` (unstorage `fs-lite` / `s3`), not mounted into Nitro's `useStorage`. Neither driver streams, so a request holds at most one 20 MiB blob. Uploads send `workspace`, `file` and `contentType` form fields through tRPC `httpLink` (Bun's multipart parser ignores a part's `Content-Type` and guesses from the file name). In T2 only the uploader (while still a workspace member) may download; T6.6 extends `canReadFile` for chat attachments. `compose.dev.yml --profile s3` runs RustFS; the test creates its bucket.
- Web auth is cut over: Convex Better Auth (`@convex-dev/better-auth`, `/api/auth` proxy, `getToken`) is gone and `/api/auth/*` reaches packages/server through the catch-all. Convex is now unauthenticated for the web app, so every Convex read that needs an identity fails until its domain moves (T4+); `setRecoveryWrapper`/device recovery stay on Convex until T7.1.
- Verified: `bun run --cwd packages/server typecheck`, `bun run --cwd packages/contracts typecheck`, `bun run --cwd packages/server test` (133 tests on a freshly migrated `radium_test`, including the `s3` variant on RustFS), `bun run --cwd packages/server build`. Web `tsc` errors unchanged from before the cutover (11 pre-existing files). Not verified: browser flows, Node runtime for the new auth paths.

### T3 Live layer

- [x] **T3.1 Log.** Valkey stream per topic, Lua appends (idempotency, close, TTL, length cap).
- [x] **T3.2 Fan-out.** One `bus` subscriber per process waking local subscribers.
- [x] **T3.3 Subscription helper.** `tracked()` replay after `lastEventId`, then tail; authorization through procedure middleware.
- [x] **T3.4 Socket lifecycle.** Close a user's sockets on sign-out and session revocation.
- [x] **T3.5 Invalidation feed.** Per-user feed on the server; web client that invalidates tRPC query keys.
- [x] **T3.6 Chat stream base.** `resumable-stream` context over the `kv`/`bus` ports (one adapter for Bun and Node).

**Done when:** on Bun and Node, over WebSocket and over SSE, a subscription resumes from `lastEventId` without gaps or duplicates after a forced disconnect; duplicate producer retries are ignored; ten Tabs on plain HTTP stay responsive; a `resumable-stream` test stream resumes from a second client.

**T3 notes (implemented):**

- Layout: `src/live/log.ts` (Lua append/read), `follow.ts` (replay + tail), `subscription.ts` (`liveInput`, `liveSubscription` → `tracked()` events), `sockets.ts` (session lifecycle), `invalidations.ts` + `router.ts` (`live.invalidations`), `chat-streams.ts` (`Services.chatStreams`). Web: `components/live-invalidations.tsx`, `reconnectTabSocket()` in `lib/trpc.ts`, shared `lib/use-page-visible.ts`.
- Log: a topic is a stream `live:{name}:log` plus a meta hash `live:{name}:meta` (hash tag, so one script touches both on a cluster). The append script validates the whole batch first (nothing is written if any entry is refused), `XADD`s, trims to `maxLen`, refreshes the TTL and `PUBLISH`es the wake in the same script, so an appended entry is never left without a wake. Sequenced entries (`seqFrom`/`seqTo`, for T9.4) keep the ACP contract: an exact retry is skipped, a different payload under an appended `seqFrom` (or one already trimmed) is `conflict`, a jump is `seq-gap`. `close` refuses later appends and ends followers after the last entry.
- Gaps: meta `floor` is the offset below which entries are gone: on (re)creation one millisecond before Valkey's clock, raised to the last trimmed ID on trim. A resume offset below it (trimmed, lagged past the cap, or from an expired incarnation) restarts at the oldest retained entry with `gap`. Reading a topic that does not exist yet creates its floor, so a subscriber that started on an empty topic resumes without a false gap.
- Subscriptions emit `{ type: "sync", reset }` first (tracked with the current offset, so every subscription has a resume point before its first entry) and again on a gap, then `{ type: "entry", data }`. Fan-out is the existing `bus`: one Valkey subscription per channel per process however many local followers share it; each woken follower `XRANGE`s from its own offset. A 30 s re-read covers lost wakes (bus delivery is at-most-once, e.g. across a Valkey reconnect).
- Socket lifecycle: Better Auth `databaseHooks.session.delete.after` publishes `auth:session-ended` (fires once per deleted row on sign-out, revocation, password reset, user deletion, expiry cleanup). The WebSocket bridge now passes the socket to `createContext`; `/api/ws` registers it there, and tRPC serves none of the socket's calls before the context resolves, so no subscription can start on an untracked socket. Sockets close with code `4401`; ended session ids are remembered 60 s against a read/announce race; a per-socket timer closes sockets whose session expires. SSE subscriptions are not covered (edge only, T13): they re-authorize on every reconnect but a running stream outlives its session.
- Invalidation feed: topic `user:{id}` (200 entries, 24 h). `invalidate(kv, userIds, keys)` must run **after** commit; delivery is best effort (state that must not be lost goes through the jobs outbox). Keys are `{ path, input? }` prefixes matched against tRPC's `[path, { input }]` query keys; nothing type-checks `path` against the router yet. A fresh subscription starts at the current end, so an entry appended between a query's SSR fetch and the feed's first `sync` is not replayed (focus refetch heals it). The web feed runs only for a signed-in identity, stops while the page is hidden and resumes after its last event on return (a `reset` refetches every tRPC query); a refused resubscribe (`UNAUTHORIZED` after a `4401` close) re-reads the session. An identity change drops the Tab socket so the next upgrade carries the new cookie.
- Chat streams: `resumable-stream/generic` with `Publisher`/`Subscriber` over the `kv`/`bus` ports instead of a Bun adapter plus `resumable-stream/ioredis`: one code path, no extra Valkey connections. Keys under `chat-stream:rs:`. Not wired to a route yet (T6.4).
- SSE: tRPC `sse.ping` every 5 s (Bun's default 10 s socket idle timeout would otherwise cut idle streams; verified with a 12 s idle stream on the Bun build) and `client.reconnectAfterInactivityMs` 15 s.
- Verified: `bun run --cwd packages/server typecheck`; `bun run --cwd packages/server test` (152 pass, 10 skip: the `s3` variant without `--profile s3`), including the log on both port adapters (retries, conflict, gap, close, cap, TTL, expired incarnation, cross-adapter wake), WebSocket and SSE resume after a server-forced disconnect without gaps or duplicates, the user feed's isolation, sign-out closing the socket with `4401`, and a `resumable-stream` stream produced on the Bun adapter resumed from the Node adapter. Against the built server on **Node** and on **Bun** (`bun run smoke` plus a throwaway script with a real session): feed resume across a dropped socket, SSE delivery, sign-out announced from another process closing the socket. Browser (Tern, `vite dev` on plain HTTP): ten signed-in Tabs each held their feed socket, all ten refetched on one invalidation, 8 concurrent HTTP queries per Tab answered in 11–26 ms; signing out in one Tab made the others re-read their session within 3 s. Not verified: SSE through an edge preset (T13), the Worker side (T8).

### T4 Workspaces

- [x] **T4.1 Schema.** `workspaces`, `workspace_members`, `workspace_settings`, `projects`, `user_preferences`.
- [x] **T4.2 Policy.** Ownership/privacy rules ported from `src/workspaces/policy.ts`.
- [x] **T4.3 Routers.** Workspace CRUD, members, archive/restore, settings, projects, preferences, sealed names.
- [x] **T4.4 Web.** Workspace provider, switcher, settings screens and Home projects on tRPC.

**Done when:** owner/member/non-member matrix tests pass against real Postgres and the web workspace screens work in the browser.

**T4 notes (implemented):**

- Layout: `src/workspaces/` (`router.ts` lifecycle + appearance, `members.ts`, `settings.ts` with `writeWorkspaceSettings()` for other domains' settings writers, `names.ts` sealed-name checks, `access.ts` + `workspaceAudience()`), `src/projects/` (`router.ts`, `policy.ts` `canManageProject`), `src/preferences/router.ts`, `src/db/schema/{projects,preferences}.ts`, migration `drizzle/*_workspaces`. Contracts: `contracts/workspaces/{appearance,names,workspace,settings}`, `contracts/projects/project`, `contracts/preferences/models`. Chat visibility predicates (`canAccessChat`, `canManageChat`) land with their only callers in T6.2.
- Names: no plaintext name/icon columns. Convex stopped writing plaintext names at the E2EE cutover, so a name and icon exist only as a box sealed to the workspace member key (`name_box`, `name_key_id`, `name_epoch`, all set or all `null` = default "Workspace"/"Project"). `setName` (workspace owner; Project creator or owner) is a compare-and-set against the box the client opened and requires the box's epoch to be the workspace's current `key_epoch` in the same `UPDATE`; the server checks capsule + envelope shape and the 16 KiB cap. The AAD is Convex's `legacyAad` byte for byte (`sealedNameAad`). Colors stay plaintext.
- Personal workspace: created by the OPAQUE `commitPayload` hook on `sign-up`, inside Better Auth's sign-up transaction (Better Auth's `user.create.after` runs after commit, so it could leave an account without a workspace). The web has no provisioning step any more. A future directory sign-in (OIDC/LDAP) should skip it (comment in `src/auth/auth.ts`).
- Serialization Convex got from OCC: workspace cap and "keep one active workspace" lock the owner's `user` row; member and Project caps lock the workspace row; `removeMember` reads `key_epoch` under the workspace row lock. Caps: 100 owned workspaces (archived included), 200 members, 200 Projects, 200 pinned/hidden models; limits answer `PRECONDITION_FAILED`.
- Differences from Convex: `removeMember` takes `userId` (the owner's member list has it) instead of an email; `workspaces.list` returns at most 200 rows; members still learn nothing about archived workspaces (`NOT_FOUND`). `workspaces.settings` returns only the Chatroom defaults members need; routing, limits and telemetry are read by their owner procedures (T5.3, T5.4, T10). `updateSettings` writes only Chain of Thought, system prompt and Worker tools.
- Not ported here, owned by later tasks: archive refusing workspaces with chats and chat detachment on member removal (T6.1), key rotation on member removal and the `keyId` check of sealed names (T7.2; until then removing a member from a keyed workspace is refused), Project Worker folders (T8.1), default/title model writers and catalogue validation of `defaultModel` on read (T5.1), tool-set/MCP default writers (T6.3), notification preferences (T10.4).
- Invalidations: workspace changes go to the whole audience (`workspaces.list`, `workspaces.settings`, `projects.list` by input); archive/restore/removal invalidate the `workspaces` prefix; member list changes go to the owner; preferences to the user.
- Web: `WorkspaceProvider` reads `workspaces.list` (no provisioning state); settings General (members, color, archive/restore), Chat defaults (Chain of Thought, system prompt), Tools (Worker tool defaults), Home/Projects and model pin/hide preferences are on tRPC. The vanilla client reaches `lib/crypto/*` through the router context (`useTRPCClient()`). Sealed names open and seal in `lib/crypto/names.ts` / `use-decrypted-names.ts`; `workspaceId` stays typed `Id<"workspaces">` for the Convex domains that have not moved. Default/title model, built-in/MCP tool defaults, `WorkspaceKeys` and key bootstrap still call Convex.
- Known gap until T7: creating a workspace or Project succeeds on the server with the default name, but the dialog then waits on Convex (key bootstrap, member key for sealing the name) and stays pending while Convex is not running; reload to dismiss. Renaming and icons need T7.2 keys.
- Verified: `bun run --cwd packages/server typecheck`, `bun run --cwd packages/contracts typecheck`, `bun run --cwd packages/server test` (175 pass, 10 skip: the `s3` variant), including the owner/member/non-member/anonymous matrix for every new procedure, caps, compare-and-set names, keyed-workspace refusal, settings privacy, creator deletion and sign-up provisioning; web `tsc` errors only in the 11 pre-existing files; `bun test src/lib` in apps/web (72 pass). Browser (Tern, `vite dev` on `:3000` + server dev on `:3001`): OPAQUE sign-up lands on Home with the personal workspace; General lists the owner, adds (case-insensitive email) and removes a member; a member added from another client appears through the invalidation feed without reload; archive moves the selection and lists the workspace under Archived, restore brings it back; color pick saves; Chain of Thought, model identity and Bash default toggles persist per workspace across reloads; a Project created from Home is listed with its color and disappears from Home when removed. Not driven in the browser: dropdown menus (workspace switcher, Project actions) did not open under Tern's input, so Project removal ran through the API.

### T5 Gateway

- [ ] **T5.1 Catalogue.** `providers`, `models`, `authors`; workspace configurations and credential metadata. From T4: default/title model writers (owner, validated against the routable catalogue) and `workspaces.settings` dropping a default that is no longer routable.
- [ ] **T5.2 API keys.** Hashed keys, create/list/rename/revoke, key auth for Hono routes.
- [ ] **T5.3 Routing.** Cursors, session affinity and cooldowns in Valkey; atomic pick and report via Lua or row locks.
- [ ] **T5.4 Limits.** `credential_limits`, `limit_events`, provider adapters, polling task.
- [ ] **T5.5 Subscriptions.** ChatGPT subscription routes and `subscription_state`.
- [ ] **T5.6 OpenAI-compatible routes.** `/api/openai/v1/chat/completions` (JSON + SSE) and `/models`.
- [ ] **T5.7 Usage recording.** `recordCompletion` as one statement per completion.
- [ ] **T5.8 Web.** Providers, credentials, keys, routing and limits screens on tRPC.

**Done when:** JSON and SSE completions record usage rows; key revocation takes effect; a tombstoned provider is not routable; model listing matches the routable set.

### T6 Chatroom

- [ ] **T6.1 Schema.** Chats, messages, members, files with `active_stream_id`. From T4: `chats.project_id` → `projects` `ON DELETE SET NULL`; `workspaces.archive` must refuse workspaces with chats; removing a member must drop their `chat_members` rows and flag those chats and their `shared` chats for rekey (Convex `revokeMemberChats`), set-based.
- [ ] **T6.2 Chat routers.** Create/fork/list/pin/scope/rename/delete, keyset pagination for lists.
- [ ] **T6.3 Tools.** Tool settings, MCP servers, Exa key, Code Mode interactions (Valkey TTL). From T4: tool-set/MCP default writers through `writeWorkspaceSettings()`; `workspace_settings.mcp_server_ids` → join table.
- [ ] **T6.4 Chat streams.** `POST /api/chat`, `GET /api/chat/:id/stream`, `chat.stop`, single active stream per chat, following [Chat streams](#chat-streams).
- [ ] **T6.5 Reaper and titles.** Heartbeat reaper task; title generation as an outbox job.
- [ ] **T6.6 Files.** Chat attachments on blobs with reference-counted deletion.
- [ ] **T6.7 Web.** Session screen on `useChat({ resume: true })`, `DefaultChatTransport` with the `204` refetch, Home lists on tRPC.

**Done when:** two Tabs see the same in-flight reply; reload resumes; closing the sender Tab does not stop the run; resuming after the run finished gets `204` and shows the saved reply; killing the server mid-run leaves the chat `Interrupted`, not stuck streaming; a personal chat stays invisible to the workspace owner.

### T7 E2EE

- [ ] **T7.1 Identities.** Identities, key bundles, device recovery, trust stores.
- [ ] **T7.2 Workspace keys.** Epochs, grants, rosters, invites, phrases, join requests. From T4: `workspaces.removeMember` with rotation (today it refuses keyed workspaces), sealed names' `keyId` checked against the epoch's member key in `storedSealedName()`, key bootstrap setting `workspaces.key_epoch`.
- [ ] **T7.3 Chat keys.** Chat keys, wraps, capsules; sealed chat content paths.
- [ ] **T7.4 Worker keys.** Worker keys and pairings.
- [ ] **T7.5 Web crypto client.** `lib/crypto/*` moves from `cryptoClient()` to tRPC.

Cutover machinery (`e2ee_migration_*`, legacy custody) is not ported.

**Done when:** existing `radium-crypto` and web crypto tests pass; a new device joins and decrypts a chat created before the switch (imported fixture).

### T8 Worker

- [ ] **T8.1 Identity.** Enrollment, worker and key tables (from `packages/worker-component`). From T4: Project Worker folders and default Worker as `project_folders (project_id, worker_id, directory, is_default)` with foreign keys to both, owner-only writes, folder UI in `project-dialog.tsx` and the Worker preselection in `session-screen.tsx`.
- [ ] **T8.2 Auth.** Challenge/complete as tRPC public procedures, ES256 JWT, `workerProcedure` re-checking revocation on every call.
- [ ] **T8.3 Presence and Gateway access.** Presence heartbeat, Worker Gateway keys.
- [ ] **T8.4 Tasks.** `worker_tasks` and `worker_chat_calls` with unique request IDs and revision-checked transitions.
- [ ] **T8.5 Downlink.** Per-Worker downlink subscription.
- [ ] **T8.6 Worker client.** `packages/worker` drops `convex/browser` for the tRPC vanilla client (`httpBatchLink` + `wsLink`, JWT in `connectionParams`).

**Done when:** a fresh Worker enrolls, pairs and runs an edit + Bash task from Chatroom; revoking it cuts access on the next call and closes its socket.

### T9 ACP

- [ ] **T9.1 Agents.** Agent definitions, catalogue, registry.
- [ ] **T9.2 Sessions and commands.** Sessions, command queue with atomic claim, deferred cleanups.
- [ ] **T9.3 Interactions.** Permission/elicitation relay.
- [ ] **T9.4 Frames.** `acp.appendFrames` on the live log with the `epoch`/`seq` check; `acp.frames` subscription; warm/cold retention as TTLs.
- [ ] **T9.5 Usage.** Turn usage, model price cache, local usage syncs.
- [ ] **T9.6 Web.** ACP session screen on tRPC.

**Done when:** a warm ACP session streams to two viewers; a Worker restart recovers its epoch; there are zero Postgres writes per frame.

### T10 Telemetry, notifications, usage

- [ ] **T10.1 Capture.** Telemetry capture/ingest as one transaction per request.
- [ ] **T10.2 Retention and GC.** Set-based retention and garbage collection.
- [ ] **T10.3 Export.** OTLP/webhook destinations and delivery jobs.
- [ ] **T10.4 Notifications.** Inbox, sealing, Web Push, device subscriptions. From T4: notification preferences as a column of `user_preferences`.
- [ ] **T10.5 Usage reads.** Activity and usage reads, operational logs screen.
- [ ] **T10.6 Web.** Telemetry, notifications and activity screens on tRPC.

**Done when:** with capture on, the owner sees a request and a member does not; a test export destination receives data; a push notification is delivered.

### T11 Importer

- [ ] **T11.1 Preconditions.** Read a `convex export` ZIP and refuse unless the ownership backfill (`migrations.ts runAll` + every `verify*`) and the E2EE cutover (`e2ee_migration_state.cutoverComplete`) are complete and no rows need `legacyContent` custody; point to the Convex runbook otherwise.
- [ ] **T11.2 Rows.** Copy table rows with IDs verbatim (invariant 1), Better Auth and OPAQUE records verbatim. From T4: `workspaces`/`projects` `legacyContent` of kind `workspace_member` → `name_box`/`name_key_id`/`name_epoch`; plaintext `name`/`icon` are dropped, so refuse rows with a non-default plaintext name and no sealed box; `projects.userId` of a missing user → `null`; `projects.folders` → T8.1 table.
- [ ] **T11.3 Secrets.** Copy Secret Store rows verbatim with the same namespaces and key versions.
- [ ] **T11.4 Files.** Copy `_storage` files into blobs.
- [ ] **T11.5 Verification.** Per-table counts and cross-table edge checks.

**Done when:** a real non-production export imports and the app works on it, including decrypting old chats.

### T12 Cutover

- [ ] **T12.1 Remove Convex.** Delete `packages/backend`, `packages/worker-component`, Convex dependencies, env and scripts.
- [ ] **T12.2 Packaging.** New Dockerfile and compose (web, server, Postgres, Valkey, Caddy).
- [ ] **T12.3 Docs.** Rewrite `architecture.md`, `deployment.md`, `api.md`, Worker/ACP transport docs, `docs/README.md`.
- [ ] **T12.4 AGENTS.md.** Adapt Commands and setup (dev/test/typecheck scripts, env files), Wiring and code ownership (`packages/server` domains, tRPC as the only first-party API, ports, live layer), Verification (real Postgres/Valkey tests, live-layer resume tests), Authorization and persisted compatibility (drop legacy bridge rules, keep ID/AAD and Secret Store invariants), Deployment/generated files (drizzle-kit migrations instead of Convex codegen/deploy). Remove every Convex-specific rule; keep product, interface and code-clarity sections.

**Done when:** a clean `docker compose up` quickstart is verified on a fresh machine and `AGENTS.md` names no Convex command or path.

### T13 Edge presets

- [ ] **T13.1 Adapters.** Edge adapters for the ports, including `resumable-stream` pub/sub.
- [ ] **T13.2 Transport.** SSE subscription link selected for edge deployments.
- [ ] **T13.3 Builds.** Cloudflare and Vercel builds.
- [ ] **T13.4 Limits.** Document subscription durations, HTTP/2 required for SSE, no in-process job runner, OPAQUE WASM loading.

**Done when:** a deployed preview passes the live-layer resume tests and a Gateway smoke test.

### T14 Admin dashboard

- [ ] **T14.1 Design.** Instance-level administration scope (users, workspaces, jobs, storage, health), designed separately.

## Data rules for the new schema

- Not carried: `balances`, `keys`, `chatroom_settings`, `telemetry_traces`/`spans`/`payloads`, `ai_apps` (confirm no writers), `storage_sweeps`, `e2ee_migration_state`/`jobs`, `e2ee_legacy_custody`/`storage`, `e2ee_telemetry_proofs`/`revisions`, `chat_frames`, `chat_viewers`, `acp_streams`, Better Auth `jwks`/`rateLimit`.
- Fields dropped: `legacyContent`, `legacyHashVersion`, `custodyFree*`, `workspaces.legacy*`/`telemetryProofRevision`, `api_keys.legacyKey`, `chat_completions.bill.balance`/`bill.key`, `aisdk_chats.balance`/`messages[]`/`chat_completions[]`/`messages_queue`, `telemetry_requests.legacy`. `mcp_servers.workspace` becomes `NOT NULL`.
- Real foreign keys with explicit `ON DELETE` policy per edge (Convex had none); a table without one documents why.
- `jsonb` only for genuinely nested documents (provider snapshots, message parts, routing weights); scalar fields that are filtered or indexed become columns.
- Ephemeral state lives in Valkey with TTLs, not Postgres: challenges, routing cursors/sessions/cooldowns, rate limits, Code Mode interactions, live-log entries.

## Verification policy for this rewrite

- Server tests run against real Postgres and Valkey from compose; no `convex-test`-style mocks for persistence or auth.
- Each task adds authorization-matrix tests for its procedures (owner, member, other user, personal chat creator, revoked Worker).
- Live-layer resume and end-of-stream tests run in CI against real Valkey.
- Web is verified in a browser per large task; Worker against a real server.
- Report unit, integration, browser and skipped verification separately (as in `AGENTS.md`).

## Open questions

- None blocking T1.
