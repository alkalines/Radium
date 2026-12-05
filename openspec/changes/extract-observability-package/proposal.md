# Extract the observability package

## Why

Telemetry (capture/ingest/reads/retention/export), usage activity reads,
and notifications become `packages/observability`. This is the sink layer:
everything else emits into it through ports, so it extracts last and leaves
by changing adapters, not callers.

## What Changes

- `packages/observability` exports: telemetry._/notifications._/usage.activity fragments, capture factory with injected sink, ingest/reads/GC services, push delivery
- Capture generalization: `createCapture({ sink, hasher, seal? })` — the server sink is the existing ingest transaction; the pure decompose/hash/canonical core is exported for embedders
- Notifications become the implementation behind chatroom/gateway `NotifyPort`s; savepoint best-effort semantics preserved
- Usage tables split by owner stays: gateway-owned completion usage in gateway, ACP usage in agent-runtime; activity reads here consume read ports/adapters from both

## Out of Scope

No capture/retention/privacy semantics changes (skip_specs); no external publishing in this change (package only).
