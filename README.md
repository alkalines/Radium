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
  provider credentials through Convex Secret Store.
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

[Explore the Gateway API](docs/deprecated/api.md)

### Radium Chatroom

Use the same gateway through Radium's built-in chat experience. The Chatroom
supports persistent conversations, model and provider selection, reasoning
controls, configurable tools, and user-connected MCP servers.

Each signed-in user can own multiple personal workspaces. Owners manage the
workspace configuration and credentials; explicit members can use its configured
models and shared chats while their personal chats remain private. The Chatroom
and public Gateway API share workspace configuration, credentials, usage records,
and the internal completion pipeline.

[See how requests move through Radium](docs/deprecated/architecture.md)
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

The repository contains intended full-image and frontend-only container paths for
self-hosting. Those container and release paths are currently blocked and
unverified pending the [workspace-layout audit](docs/tasks/09_Workspace_Operations.md);
do not treat the command below as a working quickstart until that task is
resolved. The verified development path uses the website package and Convex
Cloud described below.

Intended full-image invocation (currently blocked/unverified):

```bash
SECRET_STORE_KEYS="1:$(openssl rand -base64 32)" \
docker compose up --build
```

The intended full image would deploy the bundled Convex functions at startup and
persist backend state in a Docker volume; this behavior is not currently a
verified release path.

[Read the deployment guide](docs/deployment.md)

## Future Direction

The following offerings are planned and are not available yet:

- **Radium Membership:** a program for people and teams operating their own
  Radium deployments, with a simpler path from setup to ongoing use.
- **Radium Enterprise:** an enterprise-grade offering focused on larger
  organizations, operational requirements, and managed deployment needs.

The open-source, self-hostable foundation remains central to Radium.

## Technology

Radium is built with TanStack Start, React 19, Convex, AI SDK, Better Auth,
Tailwind CSS, shadcn/ui, and Bun.

## Local Development

### Prerequisites

- [Bun](https://bun.sh)
- A Convex account and deployment
- Credentials for at least one supported AI provider

### Quick Start

1. Install dependencies and create the frontend environment file.

   ```bash
   bun install
   cp apps/web/.env.example apps/web/.env.local
   ```

2. Link or create a Convex development deployment from the backend package.

   ```bash
   bun run --cwd packages/backend dev
   ```

3. Configure the required Convex runtime values from
   `packages/backend/.env.example` using the
   [deployment guide](docs/deployment.md#convex-cloud-development). Set
   `VITE_CONVEX_URL` and `VITE_CONVEX_SITE_URL` in `apps/web/.env.local` to this
   deployment's client and HTTP origins.

4. In another terminal, start the web application.

   ```bash
   bun run --cwd apps/web vite:dev
   ```

5. Open <http://localhost:3000> and create an account.

The application provisions a personal workspace after sign-in. The workspace
owner can import a provider, configure its credentials, and issue API keys under
**Gateway**. No balance record or initial credit value is required for new BYOK
operation. Owners can add existing Better Auth users directly as workspace
members; there is no invitation-acceptance flow.

The backend is being rewritten from Convex to `packages/server` (see the
[rewrite plan](docs/deprecated/tasks/14_Backend_Rewrite.md)); until cutover the steps above
describe the Convex stack. For the new server, `bun run dev:services` starts
Postgres and Valkey with Docker Compose, then `bun run dev` runs the server,
Vite (the web app forwards `/api` to the server) and the Worker source watcher together.
Enroll the local Worker first using [Worker setup](packages/worker/README.md);
without enrollment its startup reports an error while the other development
processes continue.

## Try The API

OpenAI-compatible endpoints are served from `VITE_CONVEX_SITE_URL`:

```bash
curl "$VITE_CONVEX_SITE_URL/api/openai/v1/chat/completions" \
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
- [Architecture](docs/deprecated/architecture.md)
- [API reference](docs/deprecated/api.md)
- [Deployment and configuration](docs/deployment.md)
- [Gateway ownership](docs/deprecated/Radium_Gateway/Ownership.md)
- [Chatroom](docs/deprecated/Radium_Chatroom.md)
- [Interface design](docs/Interface_Design.md)
- [Offline API binding codegen](docs/deployment.md#offline-api-binding-codegen)

## Commands

| Command                              | Purpose                                                                                   |
| ------------------------------------ | ----------------------------------------------------------------------------------------- |
| `bun run dev`                        | Build/watch components, start Vite, Convex, and the Worker watcher once Convex has pushed |
| `bun run dev:worker`                 | Watch and restart an enrolled Worker; see [Worker setup](packages/worker/README.md)       |
| `bun run build:components`           | Build local Convex component packages from checked-in bindings                            |
| `bun run codegen`                    | Generate Worker bindings, build the package, then generate backend bindings               |
| `bun run --cwd apps/web vite:dev`    | Start only the web app on port 3000                                                       |
| `bun run --cwd packages/backend dev` | Start and develop against Convex                                                          |
| `bun run --cwd apps/web vite:build`  | Build the production application                                                          |
| `bun run --cwd apps/web vite:start`  | Run the built application                                                                 |
| `bun run lint`                       | Lint with Oxlint                                                                          |
| `bun run format`                     | Format supported files with Oxfmt                                                         |
| `bun run format:check`               | Check formatting without writing changes                                                  |
| `bun run test`                       | Run backend unit and Convex handler tests with Vitest                                     |

## Contributing

Use Bun and run the relevant checks before opening a pull request:

```bash
bun run lint
bun run format:check packages/server packages/contracts
bun run --cwd apps/web vite:build
bun run test
```

Pass paths from the repository root to scope lint and formatting checks to the files you changed.

The test script runs all backend unit and Convex handler tests through Vitest.
Update the relevant documentation whenever behavior,
configuration, commands, or public APIs change.
