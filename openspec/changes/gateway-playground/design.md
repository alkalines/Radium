# Design

## Context

See proposal.md. Current state: Gateway settings sections are a route-param registry (`gatewaySections` + `gatewayPanels` in `apps/web/src/app/gateway/$section.tsx`) rendered inside `WorkspaceSettingsGate` (owner-only, `screen: "settings"`), with each panel owning its `WorkspacePageHeader`. Server-side, gateway procedures live in `packages/gateway/src/gateway/*-router.ts` behind owned-workspace procedures. The decisions and embeddings services (changes `gateway-decisions`, `gateway-embeddings`) are plain async services taking an explicit workspace id — directly callable in-process.

## Goals / Non-Goals

**Goals:**

- A workbench an owner can drive without curl, whose server path is provably the same code the HTTP surfaces run.
- A capability-pane registry on both sides (web + procedures) so image/video/audio later are registrations, not restructures.

**Non-Goals:**

- Persistence (history, saved requests, shareable links), anonymous/member access, or a chat playground.

## Decisions

- **In-process tRPC, not HTTP self-call.** `gateway.playground.decisions` / `.embeddings` owned procedures call the services directly, deriving the capture context the way the normal workflow does — from the workspace's telemetry settings (absent when disabled), attributed to the calling owner — rather than minting a key to self-call HTTP. The workspace comes from `ctx.workspace` (verified session), never input. There is no playground-specific capture/logging path: capture, settlement, and usage all flow through the same service hooks as HTTP calls, so a Playground call is indistinguishable in Logs/Telemetry from an equivalent key call beyond its owner attribution.
- **One capability registry in the web section.** `components/gateway/playground/` exports `PLAYGROUND_CAPABILITIES: {id, label, modelType?, Panel?, planned?}[]`; the section renders the tab/pane switch from it. Decisions and Embeddings register real panels; Image/Video/Audio register `planned: true` placeholders rendered disabled with the `Planned` Tag per the interface spec's planned-feature rule. Adding a future generator = one registry entry + one panel (and its server procedure), no section rewrite.
- **Structured editors, JSON escape hatch.** Decisions questions are edited as rows (key, primitive type, instructions; criteria as key/description lines for `choice`, ordered lines for `score`, none for `box`) with a raw-state textarea (plain text or JSON, validated by the shared zod contract server-side). Embeddings inputs are one value per line plus optional dimensions. A collapsible raw-JSON view shows the exact request body that will be sent (Machine text) so the pane doubles as documentation of the wire shape.
- **Response pane shows everything, typed summary first.** Status line (HTTP-equivalent status, latency ms, tokens, estimated/reported cost — Inter, tabular), a typed summary for the common fields (choice winner + probabilities as bars/list, noul probability, vector count/dimensions), then the full verbatim JSON in mono (bounded height, internal scroll). Errors render in the same pane with the gateway error message verbatim.
- **Wide layout as a named exception.** The settings Panel normally constrains content to the 240px-sidebar + Group-list rhythm; the Playground panes use a two-column grid (`request | response`) that collapses to one column on narrow widths. This is recorded in the interface-design delta as an exception for this screen only, keeping every other MUST rule (tokens, no shadows, mono discipline, motion) intact. No animation beyond opacity on pane switch via motion tokens; navigation stays instant per spec.
- **Contracts shared, not duplicated.** Playground request schemas live in `packages/contracts` (gateway playground namespace) and are picked by both the tRPC procedures and reused bounds from the HTTP contracts where shapes coincide (decisions questions/fields, embedding input bounds), so the pane can never send a request the HTTP surface would reject for a different reason than it reports.

## Risks / Trade-offs

- [Owners paste secrets into state and expect privacy] → Captured only through the normal workflow: sealed content only when the workspace record flags are on, fingerprints otherwise, nothing when telemetry is disabled — the same guarantees as HTTP calls with the same payloads; the pane carries no warning copy beyond the settings surface's existing owner-only framing, deliberately avoiding marketing-style disclaimer chrome.
- [Raw JSON responses can be huge (embedding vectors)] → Vector arrays render truncated in the typed summary (count + first values) and the raw pane caps rendered bytes with a "truncated for display" note; the API response itself is unchanged.
- [Two-pane exception invites layout drift elsewhere] → The exception is scoped to this section in the spec delta; reviewers can reject copy-paste of the grid on ordinary settings pages.

## Migration Plan

Additive: one new settings section value, new procedures, no schema change. Rollback = remove the section/procedures; usage rows recorded meanwhile remain valid history. Depends on `gateway-decisions` and `gateway-embeddings` landing first.

## Open Questions

- None blocking. Whether future image/video/audio panes stream progress or poll jobs is decided by those generation changes, not here.
