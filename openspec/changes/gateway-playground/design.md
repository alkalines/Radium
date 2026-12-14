# Design

## Context

The empty Session already owns a draft, an ambient layer and a Tab. Switch modes there instead of treating a generation as configuration or creating a separate chat.

## Goals / Non-Goals

**Goals:**

- A workbench an owner can drive without curl, whose server path is provably the same code the HTTP surfaces run.
- A capability-pane registry on both sides (web + procedures) so image/video/STT/TTS later are registrations, not restructures.

**Non-Goals:**

- Share links, anonymous or member access to Playground, or a chat tester.

## Decisions

- **Shared registry.** Contracts describe operations for the panels, virtual command and Code Mode namespace. Chatroom uses a host-wired Gateway port with verified turn identity and chat attribution. Recheck membership on execution. Parse only literal command arguments, never forward to Worker Bash. Include the set by default and respect explicit selection. Use editable JSON alongside structured fields, with clipboard actions for reproduction.

- **In-process tRPC, not HTTP self-call.** `gateway.playground.decisions` / `.embeddings` owned procedures call the services directly, deriving the capture context the way the normal workflow does — from the workspace's telemetry settings (absent when disabled), attributed to the calling owner — rather than minting a key to self-call HTTP. The workspace comes from `ctx.workspace` (verified session), never input. There is no playground-specific capture/logging path: capture, settlement, and usage all flow through the same service hooks as HTTP calls, so a Playground call is indistinguishable in Logs/Telemetry from an equivalent key call beyond its owner attribution.
- **Capability selection.** The web section reads active operations from `contracts/gateway/playground` and renders the corresponding editor. Keep Image, Video, STT and TTS as disabled `Planned` entries outside the executable registry so they cannot appear in tool discovery. A future connector adds its contract, editor and Gateway service binding; virtual commands and Code Mode discover it through the same registry.
- **Structured editors, JSON escape hatch.** Decisions questions are edited as rows (key, primitive type, instructions; criteria as key/description lines for `choice`, ordered lines for `score`, none for `box`) with a raw-state textarea (plain text or JSON, validated by the shared zod contract server-side). Embeddings inputs are one value per line plus optional dimensions. An editable raw-JSON view shows the exact request body that will be sent (Machine text) so the pane doubles as documentation of the wire shape.
- **Response pane shows everything, typed summary first.** Status line (HTTP-equivalent status, latency ms, tokens, estimated/reported cost — Inter, tabular), a typed summary for the common fields (choice winner + probabilities as bars/list, noul probability, vector count/dimensions), then the full verbatim JSON in mono (bounded height, internal scroll). Errors render in the same pane with the gateway error message verbatim.
- **Tab mode.** Keep the draft Composer mounted but hidden while the owner explores. Share the full-tab ambient layer across both modes. Put the wordmark above a centered Composer-shaped card with operation tabs, endpoint toolbar, editor and inspector. Returning to the draft unmounts the workbench.
- **Home.** Use an owner-only Playground filter with Home's search and recency groups. Pass only a generation ID to a fresh draft Tab and resolve it against the current account and workspace. Seed the editor once so history refreshes cannot overwrite edits.
- **Contracts shared, not duplicated.** Playground request schemas live in `packages/contracts` (gateway playground namespace) and are picked by both the tRPC procedures and reused bounds from the HTTP contracts where shapes coincide (decisions questions/fields, embedding input bounds), so the pane can never send a request the HTTP surface would reject for a different reason than it reports.

## Risks / Trade-offs

- **Cloud sessions.** Store the latest 30 successful generations up to 1.5 MB in a locked Postgres row per account and workspace. Existing device data stays on the device. Temporary runs bypass storage. Storage failure must leave the response usable. Reopening never reissues a request.
- [Raw JSON responses can be huge (embedding vectors)] → Vector arrays render truncated in the typed summary (count + first values) and the raw pane caps rendered bytes with a "truncated for display" note; the API response itself is unchanged.
- [Large payloads or unavailable storage] → Indicate when a generation cannot be saved. Keep the full live response available to copy.

## Migration Plan

Add a Gateway table with cascading account and workspace references. Removing the mode leaves ordinary Gateway usage records intact.

## Open Questions

- None blocking. Whether future image/video/STT/TTS panes stream progress or poll jobs is decided by those generation changes, not here.
