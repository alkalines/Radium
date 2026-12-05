# preferences

Per-user (not per-workspace) preferences that follow the account across workspaces — currently pinned/hidden model lists. Preferences never grant model access; they only shape what an authorized user sees.

## Start here

- **Entry:** `router.ts` (`preferencesRouter`) — the folder's only module.

## Allowed upstream imports

- **Allowed (tier 1 → tier 0):** `db`, `ports`, `trpc`, `live` (invalidations). No allowlisted exceptions.

## Spec

- [Workspaces spec](../../../../openspec/specs/workspaces/spec.md) (per-user preferences).

## Tests

- **Primary:** `router.test.ts`.

## Start here, not there

- Start (and usually finish) in `router.ts`; do not put workspace defaults here — workspace settings live in `workspaces/settings.ts`, and per-Tab client state must never be written here.
