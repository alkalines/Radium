# usage (agent-runtime)

ACP turn usage recording, Worker-reported local CLI usage, and model price matching/pricing jobs, plus the Session cost reads over them. Records are operational estimates, not prepaid charges or billing. The owner-only Activity reads over the same tables live in the observability package (`packages/observability/src/usage/`).

## Start here

- **Entry fragment:** `router.ts` (`agentUsageProcedures`: `chatCost` for chat readers, owner's `localSyncs`; spread into the host's `usage.*` assembly in `packages/server/src/usage/router.ts`).
- **Services:** `acp.ts` (`recordAcpTurn` — turn-end usage recording + pricing enqueue), `local.ts` (ccusage upload, machine procedures of `worker.*`), `pricing.ts` (`usage:price`/`usage:resolve-prices` jobs, registered at module scope — the host imports this file in `jobs/handlers.ts`), `models.ts` (pricing/matching).

## Allowed upstream imports

- **Allowed:** `../db/schema/*` (own fragments), `../workers/procedures` (local usage is reported by machines, so its report procedures are machine procedures), `chatroom/chats/access`, `gateway/db/schema/gateway` (workspace provider quotes), `platform/db`, `platform/ports`, `platform/trpc`, `platform/jobs/*`.

## Spec

- [ACP spec](../../../../openspec/specs/acp/spec.md) (ACP turn usage); secondary [Telemetry spec](../../../../openspec/specs/telemetry/spec.md) (usage reads, owner-only and privacy-filtered).

## Tests

- **Primary:** `usage.test.ts` (stays with the server suites in `packages/server/src/usage/` as a host-composition test); **also:** `models.test.ts` (pure unit suite, moved with `models.ts`).

## Start here, not there

- Start in `router.ts` for cost-read questions and `pricing.ts` for price questions; do not start in `local.ts` unless the task is the machine upload path.
- Do not expose other users' private-chat usage to workspace owners; filtering follows the telemetry privacy contract (enforced in the observability package's Activity reads).
