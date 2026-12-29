# Tasks

## 1. Keys and storage

- [x] 1.1 Move the audience, epoch and wrap validation in `packages/chatroom/src/chats/keys.ts` into a helper that chats and dashboards can share, with no behavior change. Verify that the existing chat key tests pass unmodified.
- [x] 1.2 Add dashboard key and binding statements with their own labels, and the dashboard AAD names, to `packages/crypto`. Verify with tests that a chat signature does not verify as a dashboard one.
- [x] 1.3 Add the `dashboards` tool set id (off by default) and the dashboard, key, draft, run and approval schemas to `packages/contracts`. Verify that the contracts typecheck and that `tools.test.ts` covers the new default-off id.
- [x] 1.4 Add the dashboard, member, key, wrap and revision tables to `packages/platform`. Generate the migration with `db:generate`, and verify it applies to development Postgres.

## 2. Access and management

- [x] 2.1 Add the dashboards domain to `packages/chatroom`: one access predicate, one manager rule, and the create, list, get and revision procedures, with idempotent saves per draft. Verify with server tests for each audience, the workspace owner against a Personal dashboard, and a repeated save.
- [x] 2.2 Add audience changes with rotation and rewrapping, and extend the member-removed handler. Verify with tests for widening, narrowing, a removed person and a removed workspace member.
- [x] 2.3 Add rename, restore, turn off and on, delete, and the history procedure. Verify with tests for a viewer, the creator and the workspace owner, and for history entries whose chat is open to the reader, private to someone else, and deleted.
- [x] 2.4 Add chat permissions: allow for one reply, always allow, deny for one reply, remove, lock and unlock. Verify with tests for a second chat, a second manager in the same chat, a sender who is not a manager, removal during a reply, unlock, and a deleted chat.
- [x] 2.5 Store the permission policy per person and workspace, with Ask first as the default for creating and editing. Verify with tests for a new person, a member next to the owner, and two workspaces.

## 3. Drafting and editing

- [x] 3.1 Extend `openui-validation.ts` with a dashboard mode that admits `Query`, `Mutation`, `@Run` and filter builtins for an allowed tool list and rejects queries on write tools. Verify with validator tests for each rejected case. Rich UI reply tests must stay green.
- [x] 3.2 Build the `guide`, `list`, `get`, `create` and `edit` executor with trial queries, and expose it as `tools.dashboards.*` and `radium dashboards`. Verify with tests that both paths give the same result, that quoting keeps `$` bindings intact, and that each tool set offers only its own commands.
- [x] 3.3 Store drafts in reply metadata, accept allowed dashboards in the turn request, and save edits as sealed revisions with their action, sender and source chat ID. Verify with turn tests for a draft, a repaired program, an edit, and two chats editing from the same revision.
- [x] 3.4 Add the `radium-dashboards` system skill, offered only while the tool set is on. Verify with the skills tests.
- [x] 3.5 Pause virtual commands with an input-dependent `toolApproval` for `radium_bash`, and check the stored permission again when the command runs. Verify with turn tests for each answer, a forged approval without a stored permission, and commands that must not ask.
- [x] 3.6 Let a Code Mode tool decide per call whether it needs a prompt, and add the dashboard prompt whose answer returns the program sealed to a one-time key. Verify with runtime tests for each answer, a timeout, and that no plaintext program is written to Valkey. Existing Code Mode approval tests must stay green.
- [x] 3.7 Route dashboard requests to a draft instead of an inline reply. Verify self-contained creation without MCP, guidance with write-only tools, and live query restrictions.

## 4. Live data

- [x] 4.1 Implement `dashboards.run` with dashboard authorization, the on/off check, the read-only check for queries, untrusted arguments, and per-viewer concurrency and rate limits. Verify with server tests for an allowed query, a write tool used as a query, a foreign server, a dashboard that is off and an exceeded rate limit.
- [x] 4.2 Add single-use mutation approval tokens (Valkey, `GETDEL`, bound to viewer, dashboard, tool and argument hash). Verify with tests for an approved call, a replayed token, changed arguments and a denied call.

## 5. Web keys and saving

- [x] 5.1 Add dashboard key creation, unwrapping, rotation and the background rewrap after a workspace key rotation to `apps/web/src/lib/crypto`. Verify with web crypto tests for each audience and for a rotated workspace key.
- [x] 5.2 Add the draft card with the audience choice and Save, its Open state, and the Dashboards tool set in the Tools dialog and Tools settings. Send allowed dashboards with each turn. Verify with web tests for the card states and in a browser by saving a draft.
- [x] 5.3 Add the permission prompt for both paths, with the decrypted title, the three answers and the warning for chats with other readers. Verify in a browser with Code Mode on and off.
- [x] 5.4 Add the Permission policy page at `/chatroom/permissions`, automatic answers in chats without other readers, and saving the final draft when a reply finishes. Verify with web tests for a stopped reply, two open Tabs, a locked device and a chat that becomes shared, and in a browser as a member for a create, an edit and a locked dashboard.

## 6. Web screens

- [x] 6.1 Add the Home section, the `/dashboards` route and the dashboard Tab at `/dashboards/$id` with decryption and refresh. Verify in a browser as an owner and as a member, including the empty section and an address the user cannot open.
- [x] 6.2 Wire the renderer's `toolProvider` to `dashboards.run`, add per-query error boundaries and the mutation approval dialog, and choose the filter components. Verify in a browser that refresh reloads data, a failed source shows only its error, and a denied mutation runs nothing.
- [x] 6.3 Add the manager menu (rename, access, history with restore and source chat, turn off, delete), the allowed chats and lock in the Access dialog, and **Edit in a chat**. Verify in a browser as the creator, a viewer and the workspace owner, and that a deleted chat's ID stays without a link.
- [x] 6.4 Add the Dashboards page to Workspace settings. Verify in a browser that the owner sees no sign of a member's Personal dashboard.

## 7. Integration

- [x] 7.1 End to end with a local read-only MCP server: draft a dashboard from a personal chat, save it, share it with the workspace, open it as a member with live data, edit it with Allow once, always allow a second chat, remove that chat, lock the dashboard and confirm no chat can edit it, and restore the earlier revision. Run `openspec validate --all --strict`.

## Workflow follow-up

- Archive after review, so `dashboards` becomes a main spec and the chatroom requirements merge.
