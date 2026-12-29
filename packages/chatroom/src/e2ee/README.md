# e2ee

The key rules chats and dashboards share: which signatures make an epoch trustworthy, whom its wraps may target, and what an audience change must carry.

## Start here

- **Policy:** `epochs.ts` (`validateEpoch`, `validateWraps`, `validateAudienceChange`). `chatStatements` and `dashboardStatements` keep the signed statements apart, so a key made for one can never be presented as the other's.

## Allowed upstream imports

- **Allowed:** `platform/*` (db/schema, `e2ee/policy`, ports), `contracts/*`, `radium-crypto`. Nothing from `../chats` or `../dashboards`: they call into this folder and own their rows, locks and authorization.

## Spec

- [E2EE spec](../../../../openspec/specs/e2ee/spec.md).

## Tests

- **Primary:** `packages/server/src/e2ee/keys.test.ts` (chats); **also:** `packages/server/src/dashboards/dashboards.test.ts` (dashboards).

## Start here, not there

- Identity and workspace keys are not here: see platform `e2ee/policy.ts` and `packages/server/src/e2ee/README.md`. Storing and serving chat keys is `../chats/keys.ts`, dashboard keys `../dashboards/keys.ts`.
