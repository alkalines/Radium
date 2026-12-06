# e2ee

The E2EE key authority: sealed identities, workspace keys/epochs, grants and rosters, invites and device recovery, and chat keys. The server stores sealed material only and never holds plaintext chat content; every key write is serialised by the workspace-row lock.

## Start here

- **Entry router:** `router.ts` (`e2eeRouter`, the host assembly that merges chat-key procedures from the chatroom package's `chats/keys.ts` and Worker-key procedures from the agent-runtime package into the flat `e2ee.*` namespace).
- **Policy:** `platform/e2ee/policy.ts` (`lockWorkspace`, `workspaceUsers`, `invalidKeys`) — locking and roster invariants live here.
- **Services:** `records.ts` (`commitBundle`/`activateBundle`), `workspace-keys.ts`, `directory.ts`, `account.ts`, `invites.ts`, `hooks.ts` (OPAQUE sign-up hooks consumed by `auth`).

## Allowed upstream imports

- **Allowed (to platform):** `platform/auth/transaction`, `platform/workspaces/{access,procedures}`, `platform/db`, `platform/ports`, `platform/trpc`, `platform/live`, `platform/rate-limit`; the identity directory reads chats through the platform context's `canReadChat` port.
- **Host assembly:** `router.ts` imports the chatroom package's chat-key procedures and the agent-runtime package's Worker-key procedures (`agent-runtime/workers/keys`) — bare package specifiers, outside the server tiers — into the flat `e2ee.*` namespace. The shared policy (`lockWorkspace`, `invalidKeys`, `workspaceUsers`) stays in `platform/e2ee/policy`.

## Spec

- [E2EE spec](../../../../openspec/specs/e2ee/spec.md); secondary [Workspaces spec](../../../../openspec/specs/workspaces/spec.md).

## Tests

- **Primary:** `keys.test.ts`; **also:** `contract.test.ts` (wire rules) and `hooks.test.ts` (sign-up transaction).

## Start here, not there

- Start in `policy.ts` + `router.ts`; do not start in `directory.ts` unless the task is specifically about the identity directory.
- Do not add plaintext paths or read sealed records outside `records.ts`/`workspace-keys.ts`; the server must never hold plaintext chat content.
