# notifications

Inbox notifications with sealed content, Web Push delivery, and per-user preferences. Content is sealed to the recipient before the row exists, the push fallback is an outbox job (never a second send path), and rows are retained for 7 days.

## Start here

- **Entry router:** `router.ts` (`notificationsRouter` — inbox reads/preferences).
- **Producer service:** `notify.ts` (`notifyBestEffort` — the transactional producer behind the gateway, platform-context and chatroom notify ports) and `session.ts` (`notifySession`, bound to chatroom's `NotifyPort` by `createObservability`).
- **Delivery:** `jobs.ts` (push/announce handler factories, registered by the host in `jobs/handlers.ts`), `push.ts` (Web Push/VAPID), plus `sealing.ts`, `keys.ts`, `retention.ts`.

## Allowed upstream imports

- **Allowed (sink tier 5 → tiers 0–5):** `platform/db`, `platform/ports`, `platform/jobs`, `platform/live`, `platform/trpc`, `platform/env`; never `packages/server`. As a sink it consumes events from providers only through the notify ports those packages already consume (chatroom's `NotifyPort`, the gateway's notify port, the platform context's `notifyBestEffort` — all host-wired in `http/services.ts` to `createObservability`); no producer imports this package.

## Spec

- [Notifications spec](../../../../openspec/specs/notifications/spec.md).

## Tests

- **Primary:** `notifications.test.ts` (stays with the server suites in `packages/server/src/notifications/` as a host-composition test).

## Start here, not there

- Start in `notify.ts` for "how is a notification created" and `jobs.ts`/`push.ts` for "why wasn't it delivered"; do not start in `router.ts` — reads are the thin end.
- Do not insert unsealed content or send push inline in a producer transaction; sealing precedes insert and delivery is the job.
