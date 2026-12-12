# workers

Server side of machine Workers: enrollment/pairing, machine authentication (challenge/complete, ES256 JWT), presence, sealed task dispatch and the per-Worker downlink, chat-tool grants, and Worker Gateway keys. A machine's model endpoint and its Worker execution capabilities are separate concerns, and machine functions use verified `ctx.worker`, never browser-session auth.

## Start here

- **Entry routers:** `router.ts` (`workersRouter` browser + `workerRouter` machine, including the nested ACP machine router), with `procedures.ts` (`workerProcedure`/`workerQuery`-style factories).
- **Services:** `identity.ts`, `issuer.ts` (token issuer), `tasks.ts`, `downlink.ts`, `sockets.ts`, `presence.ts`, `metrics.ts` (emit-only machine metrics: report, latest/history reads, retention prune), `keys.ts`, `gateway.ts`, `chat-tools.ts`, `selection.ts`.

## Allowed upstream imports

- **Allowed:** `../acp/router` and `../usage/local` (this package's own `worker.*` assembly), `../db/schema/*` (own fragments), `chatroom/chats/*`, `chatroom/tools/code-mode-runtime` (type), `gateway/keys` + `gateway/db/schema/gateway`, `platform/*` (`e2ee/policy`, `workspaces`, `db`, `ports`, `trpc`, `live`, `rate-limit`, `env`). No upward imports: chatroom reaches this domain only through the host-wired ports (`ChatToolsPort`, `WorkerSelectionPort`, downlink notifier in `http/services.ts`); Worker E2EE key procedures (in `keys.ts`) mount into the host's flat `e2ee.*` router, as chatroom's chat-key procedures do.

## Spec

- [Worker Backend spec](../../../../openspec/specs/worker-backend/spec.md).

## Tests

- **Primary:** `workers.test.ts` (stays with the server suites in `packages/server/src/workers/` as a host-composition test).

## Start here, not there

- Start in `router.ts` + `procedures.ts` for auth/dispatch questions and `identity.ts`/`issuer.ts` for enrollment/token questions; do not start in `sockets.ts` unless the bug is specifically about live Worker connections.
- Do not authorize machine calls with browser sessions, and do not run host work in the server process — execution belongs in `packages/worker`.
