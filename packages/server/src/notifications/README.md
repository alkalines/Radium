# notifications

Inbox notifications with sealed content, Web Push delivery, and per-user preferences. Content is sealed to the recipient before the row exists, the push fallback is an outbox job (never a second send path), and rows are retained for 7 days.

## Start here

- **Entry router:** `router.ts` (`notificationsRouter` — inbox reads/preferences).
- **Producer service:** `notify.ts` (transactional producer other domains call inside their transaction) and `session.ts` (`notifySession`, consumed by the chat turn).
- **Delivery:** `jobs.ts` (push/announce outbox jobs, registered in `jobs/handlers.ts`), `push.ts` (Web Push/VAPID), plus `sealing.ts`, `keys.ts`, `retention.ts`.

## Allowed upstream imports

- **Allowed (sink tier 5 → tiers 0–5):** `platform/db`, `platform/ports`, `platform/jobs`, `platform/live`, `platform/trpc`, and root `env.ts`. As a sink it consumes events from providers; chatroom session notifications arrive through its `NotifyPort` (host-wired in `http/services.ts` to `session.ts`'s `notifySession`). Direct producer calls still allowlisted: `acp/*` until the observability extraction moves production behind the jobs outbox.

## Spec

- [Notifications spec](../../../../openspec/specs/notifications/spec.md).

## Tests

- **Primary:** `notifications.test.ts`.

## Start here, not there

- Start in `notify.ts` for "how is a notification created" and `jobs.ts`/`push.ts` for "why wasn't it delivered"; do not start in `router.ts` — reads are the thin end.
- Do not insert unsealed content or send push inline in a producer transaction; sealing precedes insert and delivery is the job.
