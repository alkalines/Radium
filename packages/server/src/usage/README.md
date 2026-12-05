# usage

Owner-only, privacy-filtered usage and cost estimates: Gateway usage, ACP turn usage, and locally reported CLI usage, with model pricing/matching and per-chat/per-Project activity reads. Records are operational estimates, not prepaid charges or billing.

## Start here

- **Entry router:** `router.ts` (`usageRouter`).
- **Services:** `activity.ts` (privacy-filtered activity reads), `models.ts` (pricing/matching), `pricing.ts` (pricing-refresh job), `local.ts` (Worker ccusage upload, machine procedures), `acp.ts` (ACP turn usage recording).

## Allowed upstream imports

- **Allowed (tier 3 → tiers 0–3):** `chatroom/chats/access`, `gateway/gateway/credentials`, `platform/workspaces`, `platform/db`, `platform/ports`, `platform/trpc`, `platform/jobs/enqueue`.
- **Allowlisted exception:** `workers/procedures` from `local.ts` — local CLI usage is reported by machines, so the report procedures are machine procedures; removed/re-homed by the `extract-agent-runtime-package` change recorded in the boundary-maps design.

## Spec

- [Telemetry spec](../../../../openspec/specs/telemetry/spec.md) (usage reads, owner-only and privacy-filtered); secondary [ACP spec](../../../../openspec/specs/acp/spec.md) for ACP turns.

## Tests

- **Primary:** `usage.test.ts`; **also:** `activity.test.ts`, `models.test.ts`.

## Start here, not there

- Start in `router.ts` + `activity.ts` for read/filter questions and `models.ts` for pricing questions; do not start in `local.ts` unless the task is the machine upload path.
- Do not expose other users' private-chat usage to workspace owners; filtering follows the telemetry privacy contract.
