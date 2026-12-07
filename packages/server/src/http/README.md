# http

The HTTP surface behind Nitro and the process composition root: it mounts tRPC, health, Gateway, files, subscriptions, and chats, builds the process-wide `Services` singleton, relays `/api/ws`, and boots config validation plus the jobs worker. `/api/ws` terminates at the WebSocket layer and never reaches the Hono app.

## Start here

- **Entry app:** `app.ts` (`createApp`, `TRPC_ENDPOINT`) — composition root, exempt from the boundary rule.
- **Process services:** `services.ts` (`Services`, `createServices`, `getServices`) — where auth, secrets, sockets, chat streams, and the Worker issuer are built once per process; composition root, exempt from the boundary rule.
- **Lifecycle/transport:** `lifecycle.ts` (Nitro boot plugin), `ws.ts` (`/api/ws`), `client-address.ts` (shared leaf utility auth/Gateway ingress use).

## Allowed upstream imports

- **Allowed (tier 0, platform infra):** composition files (`app.ts`, `services.ts`) may import any domain — that is their job; `lifecycle.ts` imports `jobs` and `ports`, and `client-address.ts` imports only root `env.ts`.

## Spec

- [Platform spec](../../../../openspec/specs/platform/spec.md); secondary [Live Layer spec](../../../../openspec/specs/live-layer/spec.md) for `/api/ws`.

## Tests

- **Primary:** `app.test.ts`.

## Start here, not there

- Start in `services.ts` for "what exists per process" and `app.ts` for "which routes are mounted"; do not add domain logic here.
- Do not import `http/services` (runtime) from domain code — the `Services` type is imported type-only where needed, and runtime access is what creates circles with this folder.
