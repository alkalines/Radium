# subscriptions

Subscription/OAuth login flows (currently ChatGPT device login) that bind an external subscription as a Gateway credential. It owns the session store and end-session-on-unbind behaviour; it is an HTTP surface, not a tRPC router.

## Start here

- **Entry HTTP routes:** `routes.ts` (`createSubscriptionRoutes(resolveDeps)`, mounted by the host in `http/app.ts`; `../index.ts` binds it to one deps object).
- **Services:** `registry.ts` (`subscriptionAdapter`), `bind.ts` (creates/ends the Gateway credential), `chatgpt.ts`, `chatgpt-session.ts` (session/pending-login store).

## Allowed upstream imports

- **Allowed:** the platform package (`platform/...`: workspaces access, auth session, db, secrets), `contracts`, and the sibling `gateway/{credentials,providers}` and `limits/store` inside this package. Browser session and workspace access arrive through the deps object (`auth`, `workspaceAccess`), not a host `Services` import; subscription secrets arrive as config values.

## Spec

- [Gateway spec](../../../../openspec/specs/gateway/spec.md) (ChatGPT subscriptions).

## Tests

- **Primary:** `subscriptions.test.ts` (host suite, kept in `packages/server/src/subscriptions/`).

## Start here, not there

- Start in `routes.ts` then `bind.ts`; do not start in `chatgpt-session.ts` unless the task is about pending-login/session storage.
- Do not create credentials directly from routes; binding (and unbind cleanup) belongs in `bind.ts` so Gateway and limits stay consistent.
