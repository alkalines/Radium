# Tasks

## 1. Server procedures and contracts

- [x] 1.1 Add playground request/response zod contracts in `packages/contracts` (decisions state/questions/assets bounds, embeddings inputs/dimensions bounds) reusing the HTTP surfaces' bounds; verify with contracts unit tests mirroring the HTTP validation cases
- [x] 1.2 Implement owner-only `gateway.playground.decisions` and `.embeddings` procedures in the gateway router assembly calling the shared services in-process with a session-derived capture context (workspace telemetry settings, owner attribution, absent when disabled), session-derived workspace, and one usage row per committed call through normal settlement; verify with host tests (member refused, decisions call captured when enabled and absent from capture when disabled while its row remains visible via `usage.generations`, stale unroutable slug refused)

## 2. Playground section UI

- [x] 2.1 Remove the Settings section. Switch the current owner’s New Session Tab in place using an upper-left Playground control and return to the preserved draft. Add the Radium Playground ambient header and responsive developer workbench.
- [x] 2.2 Build the Decisions pane (model picker filtered to routable decisions models, state editor, typed question rows with criteria editing, send, typed summary + verbatim JSON response pane with status/latency/usage, inline errors); verify with component tests over mocked tRPC (send shape, refusal rendering, error pane)
- [x] 2.3 Build the Embeddings pane (embedding-model picker, one-input-per-line editor, dimensions/encoding controls, vector count/dimensions summary + truncated raw JSON); verify with component tests over mocked tRPC (batch shape, dimensions refusal shown verbatim)

- [x] 2.4 Add cloud history partitioned by account and workspace, open, edit, rerun, delete, and temporary generations. Test isolation, retention and storage failures.

## 3. Harness

- [x] 3.1 Wire the shared connector port, selectable default-on Radium set, virtual command and Code Mode namespace; test member access, privacy, discovery, refusal and tool selection.
- [x] 3.2 Verify editable JSON, clipboard actions, probability and vector previews and planned STT/TTS entries.

## 4. Verification

- [x] 4.1 Verify revised Tab and history behavior, web tests and production build, scoped lint/format and strict OpenSpec validation. Verify cloud history with the database-backed Gateway tests.

- [x] 4.2 Center the workbench and use expanding chat and ghost controls for return and temporary mode.
- [x] 4.3 Move generation search, reopen and delete to Home, consolidate the responsive card and verify web checks.
