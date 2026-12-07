# Design

## Context

Domain code talks to small ports, never to `Bun.*` directly — this change
exercises that promise. A subscription procedure is an async generator, so
the transport switch (WebSocket vs SSE) is a client-link choice, not a
router change.

## Decisions

- **No per-preset domain forks**: any domain change needed for edge must be
  expressible through the ports; otherwise the preset is documented as
  unsupported with the reason.
- **Jobs on edge**: no in-process runner — scheduled drain + `waitUntil`
  semantics, with the outbox contract (idempotent handlers) unchanged.
- **Auth caveat**: OPAQUE WASM loading constraints are measured, not
  assumed; if a preset cannot load it, classic email/password remains and
  the limitation is documented.

## Risks

- SSE connection limits on HTTP/1.1 (reason the WebSocket exists): edge
  presets sit behind HTTP/2 platforms; this must be verified in a deployed
  preview, not only locally.
