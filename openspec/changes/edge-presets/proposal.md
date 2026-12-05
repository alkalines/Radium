# Edge presets for the server ports

## Why

T13 of the former plan: Bun is the reference self-host runtime, but the
ports design promised Node-first and edge (Cloudflare/Vercel) adapters.
This change delivers the edge adapters and builds, or documents precisely
why a preset cannot be supported.

## What Changes

- Edge adapters for `db`, `kv`, `bus`, `blobs`, jobs, and `resumable-stream` pub/sub
- SSE subscription transport selected on edge presets (clients switch link, routers unchanged)
- Cloudflare and Vercel builds
- Documented limits: subscription durations, HTTP/2 requirement for SSE, no in-process job runner, OPAQUE WASM loading

## Out of Scope

No edge-only behavior forks in domain code; no Durable Objects/Electric/Durable Streams (rejected in the live-layer design).
