# Tasks

## 1. Server procedures and contracts

- [ ] 1.1 Add playground request/response zod contracts in `packages/contracts` (decisions state/questions/assets bounds, embeddings inputs/dimensions bounds) reusing the HTTP surfaces' bounds; verify with contracts unit tests mirroring the HTTP validation cases
- [ ] 1.2 Implement owner-only `gateway.playground.decisions` and `.embeddings` procedures in the gateway router assembly calling the shared services in-process with a session-derived capture context (workspace telemetry settings, owner attribution, absent when disabled), session-derived workspace, and one usage row per committed call through normal settlement; verify with host tests (member refused, decisions call captured when enabled and absent from capture when disabled while its row remains visible via `usage.generations`, stale unroutable slug refused)

## 2. Playground section UI

- [ ] 2.1 Register the `playground` Gateway settings section (sidebar entry, route panel, owner gate) with the capability registry rendering Decisions/Embeddings panes and disabled Planned Image/Video/Audio entries; verify with `bun run --cwd apps/web vite:build` and section unit tests
- [ ] 2.2 Build the Decisions pane (model picker filtered to routable decisions models, state editor, typed question rows with criteria editing, send, typed summary + verbatim JSON response pane with status/latency/usage, inline errors); verify with component tests over mocked tRPC (send shape, refusal rendering, error pane)
- [ ] 2.3 Build the Embeddings pane (embedding-model picker, one-input-per-line editor, dimensions/encoding controls, vector count/dimensions summary + truncated raw JSON); verify with component tests over mocked tRPC (batch shape, dimensions refusal shown verbatim)

## 3. Verification

- [ ] 3.1 Run `bun run --cwd apps/web test`, `bun run --cwd packages/server test src/gateway src/telemetry`, typechecks (`gateway`, `contracts`, `server`), root lint/format on touched paths, a manual harness-token/no-shadow pass over both panes, `openspec validate gateway-playground --strict`, and update the gateway package README map for the Playground section; verify all pass (report DB-backed checks blocked if services are down)
