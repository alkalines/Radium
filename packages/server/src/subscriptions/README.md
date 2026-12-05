# subscriptions

Subscription/OAuth login flows (currently ChatGPT device login) that bind an external subscription as a Gateway credential. It owns the session store and end-session-on-unbind behaviour; it is an HTTP surface, not a tRPC router.

## Start here

- **Entry HTTP routes:** `routes.ts` (`subscriptionRoutes`, mounted in `http/app.ts`).
- **Services:** `registry.ts` (`subscriptionAdapter`), `bind.ts` (creates/ends the Gateway credential), `chatgpt.ts`, `chatgpt-session.ts` (session/pending-login store).

## Allowed upstream imports

- **Allowed (tier 2 → tiers 0–2):** `gateway/{credentials,providers}`, `limits/store`, `secrets`, `workspaces`, `auth/session`, `db`, `ports`, and root `env.ts`; the `http/services` import in `routes.ts` is type-only (`Services`).

## Spec

- [Gateway spec](../../../../openspec/specs/gateway/spec.md) (ChatGPT subscriptions).

## Tests

- **Primary:** `subscriptions.test.ts`.

## Start here, not there

- Start in `routes.ts` then `bind.ts`; do not start in `chatgpt-session.ts` unless the task is about pending-login/session storage.
- Do not create credentials directly from routes; binding (and unbind cleanup) belongs in `bind.ts` so Gateway and limits stay consistent.
