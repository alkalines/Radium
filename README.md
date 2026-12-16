# Radium

**One gateway for your models, providers, and AI applications.**

Radium is an open-source AI gateway and chat platform designed to run on your
own infrastructure. It combines an OpenAI-compatible API, a capable AI
chatroom, and detailed generation telemetry in one deployable system.

> Radium is under active development. The Chat Completions compatibility layer
> is available today, but it does not yet cover every OpenAI API or parameter.

## The Radium Platform

### Radium Gateway

Connect AI applications to a single OpenAI-compatible endpoint while Radium
handles the providers behind it.

- Route streaming and non-streaming chat completions across configured models
  and providers.
- Configure workspace-local provider endpoints, model mappings, and bring-your-own
  provider credentials through the server's Secret Store.
- Use the shared model catalogue while each workspace controls provider
  availability, pricing, context limits, and supported parameters.
- Issue hashed, workspace-scoped `rad-sk-...` API keys.
- Record token usage, generation cost, time to first token, and completion
  duration as operational estimates; Radium does not charge or require prepaid
  credits.

Radium currently exposes:

```text
POST /api/openai/v1/chat/completions
GET  /api/openai/v1/models
```

[Explore the Gateway API](docs/api.md)

### Radium Chatroom

Use the same gateway through Radium's built-in chat experience. The Chatroom
supports persistent conversations, model and provider selection, reasoning
controls, configurable tools, and user-connected MCP servers.

Each signed-in user can own multiple personal workspaces. Owners manage the
workspace configuration and credentials; explicit members can use its configured
models and shared chats while their personal chats remain private. The Chatroom
and public Gateway API share workspace configuration, credentials, usage records,
and the internal completion pipeline.

[See how requests move through Radium](docs/architecture.md)
[Read the Chatroom ownership model](docs/deprecated/Radium_Chatroom.md)

### Radium Telemetry

Every request through the Gateway can be captured: the full request (messages,
system prompt, tools, sampling parameters and flags), each routing attempt, the
output, timing, and token usage. Content is stored once per workspace by
fingerprint, so long agent sessions don't repeat the same history, prompt, and
tools on every request. Sessions show how a conversation evolved, including
system-prompt and tool changes, retries, and rollbacks, with every branch kept.

Telemetry is opt-in per workspace. Input recording, output recording, and
retention are separate settings, Gateway telemetry is owner-only, and private
chat records are hidden from owner views. Owners can export to OTLP/HTTP
collectors or webhooks.

[How Gateway telemetry works](docs/deprecated/Radium_Gateway/Telemetry.md)

### Self-Hosted By Design

One Compose stack runs the whole system on your infrastructure: Caddy in front of the web app and the server on a single origin, with Postgres and Valkey alongside. There are no required hosted services and no prepaid billing — you bring your own provider keys.

```bash
SECRET_STORE_KEYS="1:$(openssl rand -base64 32)" \
BETTER_AUTH_SECRET="$(openssl rand -base64 32)" \
OPAQUE_SERVER_SETUP="$(bunx better-auth-opaque create-setup)" \
AUTH_PROXY_SECRET="$(openssl rand -hex 32)" \
POSTGRES_PASSWORD="$(openssl rand -base64 32)" \
docker compose up -d
```

Then open <http://localhost:3000>. Migrating an existing Convex deployment instead of starting empty is a one-off import documented in the deployment guide.

[Read the deployment guide](docs/deployment.md)

## Future Direction

The following offerings are planned and are not available yet:

- **Multi-protocol Gateway APIs:** Anthropic Messages (`POST /api/anthropic/v1/messages`), OpenAI Responses (`POST /api/openai/v1/responses`), and Gemini Interactions (`POST /api/google/v1beta/interactions`) surfaces over the one routing pipeline (including a native Google provider adapter), served embeddings (`POST /api/openai/v1/embeddings`), served Decisions and Extractions endpoints for System One models such as Jev (`POST /api/gateway/v1/decisions`, `POST /api/gateway/v1/extractions`) — also usable for chat title generation alongside the LLM title path — ACP agent provider redirect so agents such as Codex and Claude Agent can run through the Gateway, and an owner-only model Playground in Gateway settings for testing decisions and embedding models (the base for later image, video, and audio testing). Every surface records usage through Gateway Logs/Activity and, when telemetry is enabled, captures through the normal Gateway workflow — including Playground calls and title generation. These are tracked as the OpenSpec changes [`gateway-multi-protocol-apis`](openspec/changes/gateway-multi-protocol-apis/proposal.md), [`gateway-embeddings`](openspec/changes/gateway-embeddings/proposal.md), [`gateway-decisions`](openspec/changes/gateway-decisions/proposal.md), [`acp-gateway-providers`](openspec/changes/acp-gateway-providers/proposal.md), and [`gateway-playground`](openspec/changes/gateway-playground/proposal.md); the endpoints are not served until those changes land.
- **Radium Membership:** a program for people and teams operating their own
  Radium deployments, with a simpler path from setup to ongoing use.
- **Radium Enterprise:** an enterprise-grade offering focused on larger
  organizations, operational requirements, and managed deployment needs.

The open-source, self-hostable foundation remains central to Radium.

## Technology

Radium is built with TanStack Start, React 19, the AI SDK, Better Auth,
Postgres and Valkey, Tailwind CSS, shadcn/ui, and Bun.

## Local Development

### Prerequisites

- [Bun](https://bun.sh)
- Docker Compose (for the Postgres/Valkey dev services)
- Credentials for at least one supported AI provider

### Quick Start

1. Install dependencies and create the server environment file.

   ```bash
   bun install
   cp packages/server/.env.example packages/server/.env
   ```

2. Fill in the required secrets in `packages/server/.env` (`SECRET_STORE_KEYS`,
   `BETTER_AUTH_SECRET`, `OPAQUE_SERVER_SETUP`; see the
   [deployment guide](docs/deployment.md)).

3. Start Postgres and Valkey, then run everything together.

   ```bash
   bun run dev:services
   bun run dev
   ```

   `bun run dev` runs the server (port 3001), Vite (port 3000; the web app forwards
   `/api/*` to the server) and the Worker source watcher in parallel.

4. Open <http://localhost:3000> and create an account.

The application provisions a personal workspace after sign-in. The workspace
owner can import a provider, configure its credentials, and issue API keys under
**Gateway**. No balance record or initial credit value is required for new BYOK
operation. Owners can add existing Better Auth users directly as workspace
members; there is no invitation-acceptance flow.

Enroll the local Worker first using [Worker setup](packages/worker/README.md);
without enrollment its startup reports an error while the other development
processes continue.

## Try The API

OpenAI-compatible endpoints are served from the deployment origin:

```bash
curl "http://localhost:3000/api/openai/v1/chat/completions" \
  -H "Authorization: Bearer $RADIUM_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "your-model-slug",
    "messages": [{ "role": "user", "content": "Hello" }],
    "stream": false
  }'
```

## Documentation

- [Documentation index](docs/README.md)
- [Architecture](docs/architecture.md)
- [API reference](docs/api.md)
- [Deployment and configuration](docs/deployment.md)
- [Gateway ownership](docs/deprecated/Radium_Gateway/Ownership.md) (history)
- [Chatroom](docs/deprecated/Radium_Chatroom.md) (history)
- [Interface design](docs/Interface_Design.md)

## Commands

| Command                                                       | Purpose                                                                                                  |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `bun run dev`                                                 | Start the server, Vite, and the Worker watcher together                                                  |
| `bun run dev:services`                                        | Start Postgres, Valkey, and RustFS on loopback                                                           |
| `docker compose -f docker-compose-dev-full.yml up -d --build` | Build the server and web app locally and serve them through Caddy                                        |
| `bun run dev:worker`                                          | Watch and restart an enrolled Worker; see [Worker setup](packages/worker/README.md)                      |
| `docker compose up -d`                                        | Run the production stack from published GHCR images (Caddy, web, server, Postgres, Valkey) on one origin |
| `docker compose -f docker-compose-aio.yml up -d`              | Run Caddy, Postgres, Valkey, RustFS, server, and web in one published image                              |
| `bun run --cwd apps/web vite:dev`                             | Start only the web app on port 3000                                                                      |
| `bun run --cwd apps/web vite:build`                           | Build the production application                                                                         |
| `bun run --cwd apps/web vite:start`                           | Run the built application                                                                                |
| `bun run lint`                                                | Lint with Oxlint                                                                                         |
| `bun run format`                                              | Format supported files with Oxfmt                                                                        |
| `bun run format:check`                                        | Check formatting without writing changes                                                                 |
| `bun run test`                                                | Run the server packages' tests against real Postgres/Valkey                                              |

## Contributing

Use Bun and run the relevant checks before opening a pull request:

```bash
bun run lint
bun run format:check packages/server packages/contracts
bun run --cwd apps/web vite:build
bun run test
```

Pass paths from the repository root to scope lint and formatting checks to the files you changed.

The test script runs the server packages' suites (Bun tests against real Postgres/Valkey from `bun run dev:services`).
Update the relevant documentation whenever behavior,
configuration, commands, or public APIs change.
