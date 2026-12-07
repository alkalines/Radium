# live

Live data transport: one WebSocket per browser Tab (or Worker) multiplexing all tRPC subscriptions, a Valkey-stream append log with tracked resume offsets, the per-user invalidation feed, resumable chat streams, and socket lifecycle. Queries/mutations stay on HTTP.

## Start here

- **Entry router:** `router.ts` (`liveRouter`, invalidation feed).
- **Core services:** `log.ts` (sequenced append log — `appendToLog` writes, `readLog` owns the offset range/inclusive-exclusive boundary for replay), `invalidations.ts` (`invalidate` — the call every domain makes after a write), `subscription.ts` (`liveSubscription`, owns the initial `sync`/`reset` event and follower offset advancement), `follow.ts` (`followLog`, the read-then-follow loop `liveSubscription` and ACP's `acpStream` both delegate to), `chat-streams.ts` (`createChatStreams`, resumable generation streams), `sockets.ts` (session-ended socket close, used by auth/services).

## Allowed upstream imports

- **Allowed (tier 0, platform):** `auth/{auth,session}`, `ports`, `trpc`. No allowlisted exceptions.

## Spec

- [Live Layer spec](../../../../openspec/specs/live-layer/spec.md).

## Tests

- **Primary:** `log.test.ts`; **also:** `chat-streams.test.ts`, `subscription.test.ts`.

## Start here, not there

- Start in `invalidations.ts` for "clients didn't refresh" and `log.ts`/`subscription.ts` for resume/offset bugs; do not start in `sockets.ts` unless the task is connection lifecycle.
- Do not publish invalidations with anything but the per-user feed contract in `invalidations.ts`; domains must not invent their own live channels.
