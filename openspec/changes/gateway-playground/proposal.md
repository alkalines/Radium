# Gateway Playground

## Why

Decisions and embedding models have no conversational output to eyeball, so without a way to call them interactively an owner cannot tell a working credential from a misconfigured one, compare question shapes, or sanity-check probabilities and vector shapes before wiring them into titles or future features. A developer-style workbench inside Gateway settings — request on the left, raw response on the right — fills that gap now and becomes the reusable base for image, video, and audio generation testing later.

## What Changes

- Add a `Playground` section to Settings → Gateway (owner-only, like Providers and Keys) with two working capability panes: **Decisions** (state editor, typed question rows for `noul|choice|score|box`, model picker limited to routable decisions models, raw JSON response with status/latency/usage) and **Embeddings** (multi-line input editor, model picker limited to routable embedding models, optional dimensions, vector count/shape summary plus raw JSON).
- Image, Video, and Audio panes appear as disabled planned entries (documented placeholder per the interface spec's planned-feature rule), with no fake data and no actions.
- Both panes call owner-only tRPC procedures in the gateway package that run the same decisions/embeddings services as the HTTP surfaces (shared validation and bounds, same failover, one usage row per call) in-process — never an HTTP self-call, never a client-supplied workspace, and captured through the normal Gateway workflow (session-derived workspace telemetry settings attributed to the calling owner, same record flags and full-payload capture as HTTP calls (complete vectors and asset payloads included when opted in); nothing is captured when telemetry is disabled, and no playground-specific path writes telemetry or usage records).
- The layout is a wide two-pane workbench inside the settings Panel: harness tokens and primitives only, mono reserved for Machine text (model ids, JSON, numbers stay tabular Inter), and request/response content held in client component state only (discarded on reload) — server-side, only the normal capture record (when enabled) and usage row persist, exactly as for HTTP calls.

## Capabilities

### New Capabilities

- None. The Playground is a Gateway settings surface, specified across the gateway and interface-design capabilities.

### Modified Capabilities

- `gateway`: owner-only playground procedures with the normal-capture, one-usage-row, shared-validation guarantees.
- `telemetry`: Playground calls are captured through the normal workflow when telemetry is enabled (owner-attributed, workspace record flags).
- `interface-design`: the Playground screen's observable layout rules (two-pane workbench, capability panes, planned entries, client-state-only inputs).

## Impact

- `packages/gateway`: `gateway.playground` procedures (decisions and embeddings calls) in the gateway router assembly, reusing the services from `gateway-decisions` and `gateway-embeddings`; no new HTTP routes.
- `apps/web`: new `playground` gateway section (route param in `gateway/$section.tsx`, sidebar entry in gateway settings), `components/gateway/playground/` panels following the capability-registry shape (one component per capability registering into the section).
- `packages/contracts`: playground request/response zod schemas shared by client and server validation.
- Depends on `gateway-decisions` and `gateway-embeddings` (the services it exercises). No schema migration.

## Out of scope

- Chat/model playground panes in this change: image/video/audio panes are placeholders only, and a conversational chat tester would duplicate the Session surface.
- Persisting, sharing, or versioning playground requests (no history, no saved prompts, no share links).
- Non-owner access: members cannot open the section or call the procedures, matching every other Gateway configuration surface.
