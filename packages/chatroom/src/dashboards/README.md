# dashboards

Self-contained dashboards and dashboards with live MCP data: who may open them, which chats' agents may touch them, their sealed revisions and keys, the model's drafts and edits, and the calls an open dashboard makes. Titles and programs are sealed by the browser or to the dashboard's public key; the server cannot read a saved one.

## Start here

- **Entry router:** `router.ts` (`dashboardsRouter`, with the procedures of `keys.ts`, `permissions.ts` and `run.ts` spread in); `permissions.ts` also holds `permissionsRouter`, the personal permission policy.
- **Policy:** `access.ts` (`visibleDashboards` is the one SQL predicate for who may open a dashboard; `canManageDashboard` is the creator, or the workspace owner for a Workspace dashboard).
- **Agent calls:** `turn.ts` (`dashboardTurn` runs `guide`, `list`, `get`, `create` and `edit` for one reply), `requests.ts` (the inputs, shared by Code Mode and the virtual command), `guide.ts` (what the model reads before writing a program), `program.ts` (validation, patches and the trial run of each query).
- **Live data:** `run.ts` (`dashboards.run` and the single-use approval of a mutation), `servers.ts` (the names programs call MCP servers by).
- **Storage:** `revisions.ts` (append-only, refuses a stale base revision), `keys.ts` (epochs, wraps, audience changes), `member-removal.ts`.

## Allowed upstream imports

- **Allowed:** `platform/*`, `contracts/*`, `radium-crypto`, `../e2ee/epochs` (the key rules shared with chats), `../chats/{access,keys,sealing}`, and the Rich UI validator, Code Mode runtime and MCP resolution in `../tools/`.

## Spec

- [Dashboards change](../../../../openspec/changes/add-openui-dashboards/design.md); secondary [E2EE spec](../../../../openspec/specs/e2ee/spec.md).

## Tests

- **Primary:** `dashboards.test.ts` (access, audience, history, permissions), `turn.test.ts` (agent calls in real turns against a scripted model), `run.test.ts` (live data and approvals), all in `packages/server/src/dashboards/` as host-composition tests; **also:** `program.test.ts` here.

## Start here, not there

- Start in `access.ts` for "who can see this" and `permissions.ts` for "why did the agent have to ask"; they are independent.
- The stored permission row is the only authority for an agent's call. Do not trust an approval in the message history.
- Do not check that a live call appears in the program: the server cannot read it. `run.ts` treats every call as the viewer's own request.
