# usage (host assembly)

Host assembly of the browser `usage.*` reads. The ACP/local usage recording, pricing and Session cost reads live in the agent-runtime package (`packages/agent-runtime/src/usage/`); the owner-only Activity reads live in the observability package (`packages/observability/src/usage/`). This folder keeps only the assembly that merges both halves into `usage.*`, plus the host-composition tests.

## Start here

- **Entry router:** `router.ts` (`usageRouter`, the host assembly: `chatCost`/`localSyncs` from `agent-runtime/usage/router`, `activity`/`generations` from `observability/usage/router`).
- **Services:** none here — Activity reads are `packages/observability/src/usage/activity.ts`; recording/pricing are in the agent-runtime package.

## Allowed upstream imports

- **Allowed (composition root for `usage.*`):** `agent-runtime/usage/router`, `observability/usage/router`, `platform/trpc`.

## Spec

- [Telemetry spec](../../../../openspec/specs/telemetry/spec.md) (usage reads, owner-only and privacy-filtered); secondary [ACP spec](../../../../openspec/specs/acp/spec.md) for ACP turns.

## Tests

- **Primary:** `activity.test.ts`; **also:** `usage.test.ts` (host-composition suite over both halves of `usage.*`).

## Start here, not there

- Start in `router.ts` for assembly questions; for read/filter questions go to `packages/observability/src/usage/README.md`, and for recording or pricing questions to `packages/agent-runtime/src/usage/README.md`.
- Do not expose other users' private-chat usage to workspace owners; filtering follows the telemetry privacy contract.
