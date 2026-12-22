# Tasks

## 1. Contracts and storage

- [ ] 1.1 Add the `dashboards` tool set id (off by default) and the dashboard, revision, run and approval schemas to `packages/contracts`. Verify that the contracts typecheck and that `tools.test.ts` covers the new default-off id.
- [ ] 1.2 Add the `dashboards` and `dashboard_revisions` tables to `packages/platform`, with chat cascade and sealed revision columns. Generate the migration with `db:generate`, and verify it applies to development Postgres.

## 2. Chatroom tools and validation

- [ ] 2.1 Extend `openui-validation.ts` with a dashboard mode that admits `Query`, `Mutation`, `@Run` and filter builtins for an allowed tool list and rejects queries on write tools. Verify with validator tests for each rejected case. Rich UI reply tests must stay green.
- [ ] 2.2 Generate dashboard guidance with `editMode`, `toolCalls` and the selected tools. Verify with a prompt test that lists read-only tools for queries and excludes Worker tools.
- [ ] 2.3 Implement `dashboard_create`, `dashboard_edit` (with `mergeStatements`) and `dashboard_get` for chat managers' turns: validate, trial-run the queries, then seal to the turn's recipient key and save a revision. Verify with turn tests for create, a rejected program and a member turn.

## 3. Live data

- [ ] 3.1 Confirm how `@ai-sdk/mcp` exposes `readOnlyHint`, then implement `dashboards.run` with chat authorization, a read-only check for queries, untrusted arguments, and per-viewer concurrency and rate limits. Verify with server tests for an allowed query, a write tool used as a query, a foreign server and an exceeded rate limit.
- [ ] 3.2 Add single-use mutation approval tokens (Valkey, `GETDEL`, bound to viewer, dashboard, tool and argument hash). Verify with tests for an approved call, a replayed token, changed arguments and a denied call.

## 4. Web

- [ ] 4.1 Add the `/dashboards` list and `/dashboards/$id` page with decryption, refresh, an origin link and the revisions menu with restore. Verify in a browser with a seeded dashboard.
- [ ] 4.2 Wire the renderer's `toolProvider` to `dashboards.run`, add per-query error boundaries and the mutation approval dialog, and choose the filter components. Verify in a browser that refresh reloads data, a failed source shows only its error, and a denied mutation runs nothing.
- [ ] 4.3 Render dashboard tool results in replies as cards that link to the page, and add the Dashboards tool set to the Tools dialog and Tools settings. Verify with web tests for the card and the selection.

## 5. Integration

- [ ] 5.1 End to end with a local read-only MCP server: create a dashboard from a chat, reopen it with live data, edit one chart, restore the earlier revision, and confirm a personal chat's dashboard is hidden from the workspace owner. Run `openspec validate --all --strict`.

## Workflow follow-up

- Archive after review, so `dashboards` becomes a main spec and the chatroom requirements merge.
