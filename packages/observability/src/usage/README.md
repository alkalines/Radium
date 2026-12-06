# usage (observability)

Owner-only, privacy-filtered Activity reads over Gateway, ACP turn and locally reported CLI usage. Records are operational estimates, not prepaid charges or billing. The ACP/local usage recording, pricing and Session cost reads live in the agent-runtime package (`packages/agent-runtime/src/usage/`); this folder keeps the Activity reads (`activity`, `generations`), spread into the host's `usage.*` assembly in `packages/server/src/usage/router.ts`.

## Start here

- **Entry fragment:** `router.ts` (`usageActivityProcedures`: `activity`/`generations`, spread into the host's `usage.*` assembly beside the agent-runtime package's `chatCost`/`localSyncs`).
- **Services:** `activity.ts` (privacy-filtered activity reads over the gateway, agent-runtime and platform tables).

## Allowed upstream imports

- **Allowed (sink tier 5 → downward reads only):** `agent-runtime/db/schema/*` and `agent-runtime/usage/models` (ACP/local usage tables and model matching the Activity reads aggregate), `chatroom/chats/access` (privacy filtering), `gateway/credentials` + `gateway/db/schema/gateway` (completion rows and credential display names), `platform/db` (`chats`, `projects`, `workers` fragments), `platform/ports`, `platform/trpc`. Tables stay split by owner — Gateway completion usage in the gateway package, ACP usage in agent-runtime — and this package only reads them; no producer imports it back.

## Spec

- [Telemetry spec](../../../../openspec/specs/telemetry/spec.md) (usage reads, owner-only and privacy-filtered); secondary [ACP spec](../../../../openspec/specs/acp/spec.md) for ACP turns.

## Tests

- **Primary:** `activity.test.ts`, and `usage.test.ts` (both stay with the server suites in `packages/server/src/usage/` as host-composition tests over the assembled `usage.*`).

## Start here, not there

- Start in `router.ts` + `activity.ts` for read/filter questions; for recording or pricing questions go to `packages/agent-runtime/src/usage/README.md`.
- Do not expose other users' private-chat usage to workspace owners; filtering follows the telemetry privacy contract.
