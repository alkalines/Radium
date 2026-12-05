# workspaces

The ownership boundary: workspace membership, settings, caps taken under row locks, and sealed names. Owners manage configuration, credentials, API keys, MCP servers, defaults, and telemetry; explicit members use configured models and shared chats, and Better Auth organizations never grant access.

## Start here

- **Entry router:** `router.ts` (`workspacesRouter`).
- **Policy:** `access.ts` (`loadWorkspaceAccess`, `workspaceAudience`) — the authorization check every other domain reuses; change access rules here, not in callers.
- **Procedure factories:** `procedures.ts` (`workspaceProcedure`, `ownedWorkspaceProcedure`); **services:** `members.ts`, `settings.ts`, `names.ts`.

## Allowed upstream imports

- **Allowed (tier 0, platform):** `db`, `ports`, `trpc`, `live`, `auth` schema, and root `env.ts` (via ports).
- **Allowlisted exceptions:** `e2ee/policy` + `e2ee/workspace-keys` (member removal must destroy keys/epochs), `chats/audience` (`revokeMemberChats` on removal), and `gateway/routable` (`routableModelSlugs` when reading settings) from `members.ts`/`settings.ts` — each is removed by its owning extraction change (`extract-platform-package`, `extract-chatroom-package`, `extract-gateway-package`), as recorded in the boundary-maps change design.

## Spec

- [Workspaces spec](../../../../openspec/specs/workspaces/spec.md).

## Tests

- **Primary:** `router.test.ts`; **also:** `procedures.test.ts` for the access factories.

## Start here, not there

- Start in `access.ts` + `procedures.ts`; do not start in `members.ts`/`settings.ts` if the question is "who may do this" — that answer lives in `access.ts`.
- Do not copy membership checks into other domains; import `loadWorkspaceAccess`/`workspaceProcedure` instead.
