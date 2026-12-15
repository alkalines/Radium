# Design

## Context

A generation is neither a chat nor workspace configuration: it is a one-off experiment against Gateway models. Give it its own screen at `/playground` — entered from a New Session draft or Home's saved-run list — instead of a mode inside the Session Tab (which made experiments look like drafts and hid them behind `/chat`) or a Settings section.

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
- **Structured editors, JSON escape hatch.** Decisions questions are edited as rows (key, primitive type, instructions; criteria as key/description lines for `choice`, ordered lines for `score`, none for `box`) with a raw-state textarea (plain text or JSON, validated by the shared zod contract server-side). Extractions fields are edited as rows (key, scalar type, instructions; item type for `list`; `estimate`/`forecast` bounds stay available through raw JSON). Embeddings inputs are one value per line plus optional dimensions. An editable raw-JSON view shows the exact request body that will be sent (Machine text) so the pane doubles as documentation of the wire shape.
- **Response pane shows visual results, not raw JSON.** Status line (HTTP-equivalent status, latency ms, tokens, estimated/reported cost — Inter, tabular), then a typed visualisation: embeddings as a vector map (dimensions across, vectors down; brand/signal hue for sign, shade for magnitude, sampled past display caps with a note), extractions as the state text with answered spans highlighted beside per-field value/confidence/null-probability cards, decisions as winner + probability bars. There is no raw JSON pane; the full payload stays one Copy away, and error envelopes render their message verbatim in the pane.
- **Standalone screen.** `/playground` owns the Panel (`screen: "playground"`, no Session Tab connects; the Playground is its own Tab — the single one, holding the workbench so a round trip through another Tab keeps its editor, operation, Temporary state and response mounted, and reopening the URL focuses it instead of stacking a second one). The workbench fills the Panel: a toolbar (wordmark with the Experimental tag, an operation selector listing the planned operations disabled with icons and tags, Temporary toggle, New generation), then editor and inspector side by side, stacked on narrow screens, each scrolling on its own. The editor's Parameters/JSON switch is a selector of the same kind. Both selectors follow the Chatroom Model control's shape — ghost trigger with the current choice, popover list with a check on the active row — instead of a native/Radix select, whose trigger could not show the current icon and label reliably. A Copy curl command button pinned at the editor's bottom recreates the request against the HTTP surface. No ambient field — that artwork belongs to the empty Session; the wordmark in the toolbar is small and static-height, an owner-requested exception for this screen. The equivalent HTTP method/path is not a toolbar: the browser calls tRPC in-process, so the pane leads with Run and the JSON, and the HTTP path sits as a muted Machine-text note in the response footer for reproduction alongside Copy command. **Toolbar arrangement.** The back and Temporary pills are the same expanding control as the New Session entry, but inside the toolbar they drop the outline they need over the Session's ambient artwork: a ghost chip at the selectors' 28px height, `bg-accent` while Temporary is pressed, so one flat row reads instead of two bordered discs among ghost chips. The row is a three-column grid at `lg` (controls, centered wordmark, trailing controls) rather than absolutely positioned pills, because an expanding label would otherwise grow under the centered wordmark. Below `lg` two `1fr` columns cannot fit an open pill beside the wordmark, so the wordmark takes its own first line and the controls share the second.
- **Home.** Use an owner-only Playground filter with Home's search and recency groups. Pass only a generation ID as `/playground?generation=<id>` and resolve it against the current account and workspace. Seed the editor once so history refreshes cannot overwrite edits.
- **Contracts shared, not duplicated.** Playground request schemas live in `packages/contracts` (gateway playground namespace) and are picked by both the tRPC procedures and reused bounds from the HTTP contracts where shapes coincide (decisions questions/fields, embedding input bounds), so the pane can never send a request the HTTP surface would reject for a different reason than it reports.

## Risks / Trade-offs

- **Cloud sessions.** Store the latest 30 successful generations up to 1.5 MB in a locked Postgres row per account and workspace. Existing device data stays on the device. Temporary runs bypass storage. Storage failure must leave the response usable. Reopening never reissues a request.
- [Raw JSON responses can be huge (embedding vectors)] → Vector arrays render truncated in the typed summary (count + first values) and the raw pane caps rendered bytes with a "truncated for display" note; the API response itself is unchanged.
- [Large payloads or unavailable storage] → Indicate when a generation cannot be saved. Keep the full live response available to copy.

## Migration Plan

Add a Gateway table with cascading account and workspace references. Removing the mode leaves ordinary Gateway usage records intact.

## Open Questions

- None blocking. Whether future image/video/STT/TTS panes stream progress or poll jobs is decided by those generation changes, not here.
