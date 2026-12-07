# projects

Projects: folder-like grouping of chats inside a workspace, with sealed names. Creators and workspace owners manage a Project; members create and read. Projects are also the run-target/folder binding for Worker execution and the grouping for per-Project usage totals.

## Start here

- **Entry router:** `router.ts` (`projectsRouter`).
- **Policy:** `policy.ts` (`canManageProject`).

## Allowed upstream imports

- **Allowed (tier 1 → tier 0):** `workspaces/{access,names,procedures}`, `db`, `ports`, `trpc`, `live`. No allowlisted exceptions.

## Spec

- [Workspaces spec](../../../../openspec/specs/workspaces/spec.md) (projects).

## Tests

- **Primary:** `router.test.ts`.

## Start here, not there

- Start in `router.ts` + `policy.ts`; do not start in `chats/` for Project questions — chat↔Project linking is consumed from here, and per-Project usage totals are read through `usage/`.
