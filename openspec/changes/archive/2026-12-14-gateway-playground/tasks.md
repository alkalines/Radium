# Tasks

## 1. Server procedures and contracts

- [x] 1.1 Add playground request/response zod contracts in `packages/contracts` (decisions state/questions/assets bounds, embeddings inputs/dimensions bounds) reusing the HTTP surfaces' bounds; verify with contracts unit tests mirroring the HTTP validation cases
- [x] 1.2 Implement owner-only `gateway.playground.decisions` and `.embeddings` procedures in the gateway router assembly calling the shared services in-process with a session-derived capture context (workspace telemetry settings, owner attribution, absent when disabled), session-derived workspace, and one usage row per committed call through normal settlement; verify with host tests (member refused, decisions call captured when enabled and absent from capture when disabled while its row remains visible via `usage.generations`, stale unroutable slug refused)

- [x] 1.3 Add the extractions connector on the same decisions-type models: contract registration, owner-only `gateway.playground.extractions` procedure through `createExtraction`, model listing and the Chatroom virtual-command/Code Mode exposure; verify with contracts tests and the DB-backed Gateway test (member refused, one `decisions`-kind usage row, answers returned)

## 2. Playground section UI

- [x] 2.1 Remove the Settings section. Serve the Playground as its own owner-only `/playground` screen (no Session Tab) filling the Panel as a responsive developer workbench, entered from the New Session launcher and Home's saved-run list, with a member visiting directly shown the owner-only boundary.
- [x] 2.2 Build the Decisions pane (model picker filtered to routable decisions models, state editor, typed question rows with criteria editing, send, typed summary + verbatim JSON response pane with status/latency/usage, inline errors); verify with component tests over mocked tRPC (send shape, refusal rendering, error pane)
- [x] 2.3 Build the Embeddings pane (embedding-model picker, one-input-per-line editor, dimensions/encoding controls, vector count/dimensions summary + truncated raw JSON); verify with component tests over mocked tRPC (batch shape, dimensions refusal shown verbatim)

- [x] 2.4 Add cloud history partitioned by account and workspace, open, edit, rerun, delete, and temporary generations. Test isolation, retention and storage failures.
- [x] 2.5 Replace the raw JSON response pane with visual results: the embeddings vector map, extraction span highlighting over the state text, and decisions probability bars, keeping verbatim error messages and copy-response; add the Extractions editor pane. Verify with component tests over rendered summaries.

## 3. Harness

- [x] 3.1 Wire the shared connector port, selectable default-on Radium set, virtual command and Code Mode namespace; test member access, privacy, discovery, refusal and tool selection.
- [x] 3.2 Verify editable JSON, clipboard actions, probability and vector previews and planned STT/TTS entries.

## 4. Verification

- [x] 4.1 Verify revised Tab and history behavior, web tests and production build, scoped lint/format and strict OpenSpec validation. Verify cloud history with the database-backed Gateway tests.

- [x] 4.2 Fill the Panel with the workbench (toolbar, editor and inspector; the HTTP path demoted to the response footer) and use the expanding New Session launcher plus the toolbar Temporary toggle.
- [x] 4.3 Move generation search, reopen and delete to Home, consolidate the responsive workbench and verify web checks.

- [x] 4.4 Arrange the toolbar as one row: ghost pills for the way back and Temporary at the selectors' height, the wordmark centered by a three-column grid at `lg`, and the wordmark on its own line below it.
