# Worker re-enrollment

## Why

A Worker whose local state is unusable — a previous-backend (v1–v3) state file, or a lost credential-store entry — cannot authenticate again: enrollment recovery requires proof with the original key, so today the only path is adding a brand-new Worker entry, which orphans the old handle and everything bound to it (chat Worker selections, project folders, history under that Worker ID). The workspace owner should be able to re-enroll an existing Worker with a fresh keypair through the normal web + CLI flow, keeping its identity.

## What Changes

- New owner-only `workers.createReenrollment` browser procedure: mints a short-lived, single-use re-enrollment bound to one existing active Worker of the workspace (same issuer, key-epoch, and rate-limit gates as `createEnrollment`).
- New v4 setup code (`radium-worker-v4.`) for re-enrollment, naming the target Worker; the existing v3 setup code and pairing code formats are unchanged.
- `worker setup` accepts a v4 code against a stale local state (previous-backend format, or a v4 state whose credential is missing): the old local state is discarded, a fresh keypair enrolls, and the server returns the **same Worker ID** with a bumped identity epoch. Setup then pairs as today, publishing fresh E2EE keys.
- Server completion of a re-enrollment rotates the Worker's key material (public key, thumbprint, key selector) and bumps its identity epoch in the same transaction that records the enrollment; tokens and proofs under the old key stop working immediately. Revoked Workers cannot be re-enrolled.
- Workers page gains a **Re-enroll** action on an existing Worker row that builds the v4 code in the browser (pairing secret sealed as for setup codes) and shows it like a setup code.

## Capabilities

### New Capabilities
- None.

### Modified Capabilities
- `worker-backend`: enrollment gains an owner-authorized re-enrollment path that rotates an existing Worker's key and preserves its Worker ID; the v4 setup code becomes a second recognized enrollment code format.

## Impact

- Server: `packages/agent-runtime` (`workers/router.ts` new procedure, `workers/identity.ts` completion branching, `db/schema/workers.ts` enrollment discriminator + check constraint, generated migration).
- CLI: `packages/worker` (`protocol.ts` v4 parsing, `auth/enrollment.ts` state replacement on re-enroll code) and `packages/contracts` (v4 prefix/format documentation).
- Web: `apps/web` crypto builder for the v4 code and the Workers page Re-enroll action/dialog.
- No new ports, jobs, or topics; `worker.*` machine surface gains no new procedures (re-enrollment completes through the existing challenge/proof enrollment completion).

## Out of Scope

- Recovering a Worker whose owner never mints a re-enrollment code ( possession of the code by the machine is the authorization; there is no server-side key reset without it).
- Changing revocation semantics: revoked Workers stay revoked for good and cannot be re-enrolled.
- Migrating or converting previous-backend local state files in place; the re-enroll setup discards them after the code validates.
- Any change to pairing codes, roster certification, or task/ACP protocols.
