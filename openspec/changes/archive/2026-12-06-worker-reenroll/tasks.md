## 1. Contracts and schema (agent-runtime)

- [x] 1.1 Add the `reenroll` enrollment kind to `workerEnrollments` (`packages/agent-runtime/src/db/schema/workers.ts`): kind column defaulting to `enroll`, kind-aware completion check constraint, kind-aware unused-enrollment prune predicate; regenerate with `bun run --cwd packages/server db:generate` and confirm the migration is additive only.
- [x] 1.2 Document the v4 re-enrollment code format in `packages/contracts/src/worker/auth.ts` (new prefix constant; bundle schema unchanged) and export it for the CLI/web parsers.

## 2. Server: re-enrollment minting and rotation (packages/agent-runtime)

- [x] 2.1 Add `workers.createReenrollment` owner procedure beside `createEnrollment` in `workers/router.ts`: active-Worker-of-workspace check, same issuer/key-epoch/rate-limit gates, enrollment row pre-bound to the Worker with kind `reenroll`, same bundle output.
- [x] 2.2 Branch `completeEnrollment` in `workers/identity.ts` by kind under the enrollment row lock: completed-row recovery first (idempotent retry), then reenroll rotation (key material, selector, epoch bump, Gateway key revoke) or existing enroll insert; expiry only on the not-completed path.
- [x] 2.3 Extend `workers.test.ts` (stays server-side): rotation returns the same Worker ID with bumped epoch and old-key proofs/tokens refused; same-key retry idempotent; different-key completion refused; non-owner mint refused; revoked-target and expired/revoked-code completion refused; wrong-workspace code refused; dispatch to the re-enrolled Worker (with re-pairing) still seals end-to-end.

## 3. Worker CLI: v4 code and stale-state replacement (packages/worker)

- [x] 3.1 Parse `radium-worker-v4.` codes in `protocol.ts` (exact keys incl. `kind: "reenroll"` and `workerId` pin; v3/v1-pair parsing unchanged) and assert the completed identity's Worker ID matches the pin.
- [x] 3.2 In `auth/enrollment.ts` setup flow, discard existing local state (previous-backend, identity-bearing, or credential-missing) via `forgetWorkerState` when — and only when — the code is a re-enroll code; v3 setup behavior unchanged.
- [x] 3.3 Extend CLI tests (`auth.test.ts` / `trust.test.ts`): v4 parse accept/reject matrix (wrong kind, missing workerId, extra keys, expired); setup replaces v2 state and credential-missing v4 state and enrolls under the pinned Worker ID; v3 setup against v2 state still refuses with previous-backend guidance.

## 4. Web: Re-enroll action and code builder (apps/web)

- [x] 4.1 Add `createWorkerReenrollmentCode` in `lib/crypto/workers.ts` (calls `workers.createReenrollment`, then `newPairing` targeted at the Worker; same expiry composition as setup codes) with unit coverage beside the existing code-builder tests.
- [x] 4.2 Add the Re-enroll action on active Worker rows in `worker-management.tsx` reusing the setup-code dialog (copy/revoke/expiry); revoked rows show no Re-enroll action.

## 5. Wire and prove unchanged

- [x] 5.1 Run typechecks (contracts, agent-runtime, worker, server, web build), the oxlint code-quality test, and lint/format on touched paths; re-run `db:generate` to confirm no schema drift after the migration.
- [x] 5.2 Run the full affected suites: server `workers.test.ts` + `acp.test.ts` enrollment matrix, worker CLI unit suites, web crypto worker tests — existing v3 enrollment/recovery/pairing behavior unchanged.
- [ ] 5.3 Real-process check: with an existing Worker whose local credential entry is deleted, mint a re-enrollment code in the browser, `worker setup` with it, confirm the same Worker ID online in the Workers page, re-pair certification completes, and a sealed Read task succeeds against a chat still bound to that Worker ID.
