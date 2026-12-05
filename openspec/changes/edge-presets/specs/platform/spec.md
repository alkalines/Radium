# Platform — Delta (edge presets)

## ADDED Requirements

### Requirement: Edge presets run on the same ports

The server SHALL build and run on edge presets (Cloudflare, Vercel) through
the same port interfaces, with edge adapters for db/kv/bus/blobs/jobs and
resumable-stream pub/sub. Domain code MUST NOT gain per-preset forks.

#### Scenario: Deployed preview passes smoke

- **WHEN** a Cloudflare/Vercel preview of the server is deployed
- **THEN** it passes the live-layer resume tests and a Gateway smoke test

### Requirement: Edge subscriptions use SSE

On presets that cannot hold WebSockets, subscriptions SHALL use the SSE
transport (`httpSubscriptionLink`) with the same procedures and
`lastEventId` resume; `ping` keeps idle streams alive.

#### Scenario: Resume over SSE

- **WHEN** an SSE client disconnects and reconnects with its last event ID on an edge preset
- **THEN** it resumes without gaps or duplicates

### Requirement: Edge limitations are documented

Presets that cannot support a capability (in-process job runner, OPAQUE
WASM loading, subscription duration limits, HTTP/2 requirement for SSE)
SHALL document the limitation and the fallback instead of failing silently.

#### Scenario: Unsupported preset behavior is explicit

- **WHEN** a preset cannot run the in-process job runner
- **THEN** deployment docs state the scheduled-drain behavior and its limits
