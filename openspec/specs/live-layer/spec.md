# Live Layer

## Purpose

Live data transport: one WebSocket per browser Tab or Worker multiplexing all
tRPC subscriptions (SSE only on edge presets), a Valkey-stream append log
with tracked offsets, the per-user invalidation feed, and socket lifecycle.
Queries/mutations stay on HTTP.

## Requirements

### Requirement: One socket multiplexes every subscription

Each client SHALL hold one WebSocket (`wsLink`); all subscriptions share it.
Browser sockets authenticate from the session cookie on the upgrade request
whose `Origin` host matches `X-Forwarded-Host` (else `Host`); mismatches are
refused (`403` built server). No subscription starts before the context
resolves on an untracked socket.

#### Scenario: Cross-site upgrade refused

- **WHEN** a page on another origin opens the WebSocket upgrade
- **THEN** the upgrade is refused before any call is served

### Requirement: The log is append-atomic with resume offsets

Each topic SHALL be a Valkey stream appended through Lua (whole-batch
validation, idempotent sequenced retries, `close` refuses later appends,
length cap + TTL). Entry IDs are the `tracked(offset)` resume points
(`lastEventId`); sequenced topics keep the ACP contract (exact retry skipped,
conflicting payload is `conflict`, jump is `seq-gap`).

#### Scenario: Resume after forced disconnect

- **WHEN** a client drops and reconnects with its last event ID on Bun and on Node, over WebSocket and SSE
- **THEN** it replays without gaps or duplicates, and duplicate producer retries are ignored

### Requirement: Gaps restart from the retained floor with a reset

A resume offset below the retained floor (trimmed, capped, or expired
incarnation) SHALL restart at the oldest retained entry and emit
`{ type: "sync", reset: true }` before entries; every subscription emits an
initial tracked `sync` so it always has a resume point.

#### Scenario: Lagging subscriber gets reset

- **WHEN** a subscriber resumes from an offset that has been trimmed
- **THEN** it receives a reset sync followed by the retained entries, never a silent hole

### Requirement: Fan-out uses one bus subscriber per process

Local subscribers SHALL be woken by one shared bus connection per process
per channel; each woken follower re-reads its own offset range. A 30 s
re-read MUST cover lost wakes (bus delivery is at-most-once).

#### Scenario: Lost wake still delivers

- **WHEN** a bus wake is lost (e.g. across a Valkey reconnect)
- **THEN** the follower still receives the entry within the re-read interval

### Requirement: Session end closes sockets

Sign-out, revocation, and session deletion SHALL close the user's sockets
(code `4401`) via the auth deletion hook; ended session IDs are remembered
briefly against read/announce races, and expiry timers close idle sockets.

#### Scenario: Sign-out in one Tab closes the others

- **WHEN** a session is deleted in one Tab
- **THEN** every other Tab socket for that session closes with `4401` within seconds and re-reads its session

### Requirement: Invalidations are a best-effort per-user feed

Writes SHALL append `{ keys }` to the user's feed _after_ commit; delivery is
best effort (must-not-lose state goes through the jobs outbox). The web feed
stops while hidden, resumes from its last event, and a refused resubscribe
re-reads the session. A fresh subscription starts at the current end.

#### Scenario: One write refreshes ten Tabs

- **WHEN** an invalidation is appended for a user with ten open Tabs on plain HTTP
- **THEN** all ten refetch matching tRPC queries and stay responsive

### Requirement: Chat generations use resumable streams, not the log

`POST /api/chat` SHALL hand the AI SDK stream to `resumable-stream` over the
kv/bus ports; other Tabs/devices attach via `GET /api/chat/:id/stream`. The
producer keeps the replay buffer in memory; a second reader is the only case
that publishes to Valkey.

#### Scenario: Cross-runtime resume

- **WHEN** a stream produced on the Bun adapter is resumed from a client of the Node adapter
- **THEN** the replay is delivered to the second reader
