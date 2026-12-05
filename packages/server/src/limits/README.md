# limits

Per-credential usage limits for Gateway credentials: passive capture from routed attempts plus active polling through provider adapters (ChatGPT/Codex, OpenRouter), snapshot/meter storage, alert thresholds, and limit-event notifications.

## Start here

- **Entry router:** `router.ts` (`limitsRouter`, nested as `gateway.limits` — not a top-level tRPC router).
- **Services:** `store.ts` (snapshots — `updateSnapshot` is the write path polling lands on; `recordAttemptLimits` for routed attempts), `poll.ts` (active polling — `pollAndRecord`/`runLimitsPoll` dispatch to an adapter then `updateSnapshot`), `capture.ts` (`createLimitCapture`, called from Gateway routing), `events.ts`, `meters.ts` (throttle/hysteresis/alerts), `adapter.ts` (`LimitAdapter` contract) + `adapters/{chatgpt,openrouter}.ts` (`openRouterLimitAdapter`, `parseOpenRouterKey`).

## Allowed upstream imports

- **Allowed (tier 2 → tiers 0–2):** `gateway/{credentials,providers,routing/failures}`, `subscriptions/chatgpt` (adapter), `secrets`, `workspaces`, `db`, `ports`, `trpc`, `live`, and root `env.ts`.
- **Allowlisted exception:** `notifications/notify` from `events.ts` — limit alerts notify directly today; removed when notification delivery moves fully behind the jobs outbox (extract-observability change), as recorded in the boundary-maps design.

## Spec

- [Gateway spec](../../../../openspec/specs/gateway/spec.md) (credential limits); secondary [Notifications spec](../../../../openspec/specs/notifications/spec.md).

## Tests

- **Primary:** `limits.test.ts`; **also:** `meters.test.ts`, `adapters/chatgpt.test.ts`, `adapters/openrouter.test.ts`.

## Start here, not there

- Start in `router.ts` for reads/settings and `capture.ts`/`poll.ts` for how a snapshot is produced; do not start in `meters.ts` — it only interprets snapshots into alerts/throttling.
- Do not add a provider adapter inline in `poll.ts`; adapters live under `adapters/` behind `adapter.ts`.
