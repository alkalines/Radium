# Architecture

Radium is one server process behind the web app's single origin, with Postgres as the system of record and Valkey for ephemeral/live state. Behavior contracts live in [`openspec/specs/`](../openspec/specs/) (one spec per capability: platform, workspaces, e2ee, gateway, chatroom, worker-backend, acp, telemetry, notifications, live-layer, interface-design); this page only maps the shipped system onto the repository.

## Runtime pieces

- **`apps/web`** — the TanStack Start client and web server. It renders the harness UI (see the [interface-design spec](../openspec/specs/interface-design/spec.md)) and forwards `/api/*` to the server (`SERVER_URL`, default `http://localhost:3001`), relaying `/api/ws` upgrades through its Nitro route because route handlers cannot upgrade.
- **`packages/server`** — the composition host: the Nitro/Hono/tRPC entry, service wiring, root-router assembly, job-handler registration, the aggregated Drizzle schema and migrations history, and the one-shot Convex-export importer. It owns no domain logic of its own beyond composition and the not-yet-extracted `e2ee`/`files` remainders.
- **`packages/platform`** — tier-0 domains every other package depends on: ports (Postgres/Valkey/blob adapters), Drizzle schema fragments, secrets, auth, workspaces, projects, preferences, files policy/store, jobs outbox, the live layer and rate limiting. Server code imports it as `platform/...`; it never imports the server.
- **`packages/gateway`** — provider/credential/model routing, limits, and ChatGPT subscription logins, with the OpenAI-compatible HTTP surface at `/api/openai/v1/*`. See the [gateway spec](../openspec/specs/gateway/spec.md).
- **`packages/chatroom`** — chats, titles, the generation turn, tools (MCP, Code Mode, session tools) and chat files. See the [chatroom spec](../openspec/specs/chatroom/spec.md).
- **`packages/agent-runtime`** — Worker enrollment/presence/task dispatch and the ACP host/relay, plus local usage recording and pricing. See the [worker-backend spec](../openspec/specs/worker-backend/spec.md) and the [ACP spec](../openspec/specs/acp/spec.md).
- **`packages/observability`** — request capture and telemetry reads/export, notifications and Web Push delivery, and the usage Activity reads. See the [telemetry spec](../openspec/specs/telemetry/spec.md) and the [notifications spec](../openspec/specs/notifications/spec.md).
- **`packages/contracts`** — shared zod contracts (no runtime or database code) used by the server packages, the web app and the Worker. **`packages/crypto`** is the shared WebCrypto/HPKE core for E2EE; see the [e2ee spec](../openspec/specs/e2ee/spec.md).
- **`packages/worker`** — the per-machine execution agent. It connects outbound to the server (tRPC plus the `/api/ws` WebSocket), opens no inbound listener, and owns file/command execution and ACP stdio agents on that machine. Setup and operation: [`packages/worker/README.md`](../packages/worker/README.md).

Every folder under the server-side packages has a `README.md` domain map (purpose, entry files, allowed upstream imports, spec link, primary test) — start there, not with a tree-wide search.

## Data and live state

Postgres (via Drizzle, one migration history aggregated in `packages/server/src/db/schema/index.ts`) is the system of record; primary keys are text and imported rows keep their original ids verbatim because E2EE AAD binds them. Valkey holds ephemeral state: live frames and invalidation fan-out (the [live-layer spec](../openspec/specs/live-layer/spec.md)), resumable streams, presence, and rate-limit windows. Work enqueued from a mutation goes through the jobs outbox in the same transaction; the server's in-process job worker drains it.

## Requests

Browser, Worker and API clients all talk to one origin. In the Compose stack Caddy routes `/api/*` (HTTP, SSE and WebSocket upgrades) straight to the server and everything else to the web app; in local development the web app's own `/api/*` forward and `/api/ws` relay do the same job, so there is no CORS or per-service URL configuration. The OpenAI-compatible Gateway endpoints are documented in [`docs/api.md`](./api.md) and specified in the [gateway spec](../openspec/specs/gateway/spec.md); the preserved Convex-era originals under [`docs/deprecated/`](./deprecated/README.md) are history, not current behavior.
