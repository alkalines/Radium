# Proposal

## Why

Rich UI replies are snapshots: once a reply ends, its chart can't refresh, and its numbers are only as current as the turn that wrote them. People want to keep views they check regularly, such as sales, incidents or usage, and to open them again with live data without asking the model each time. OpenUI now offers Dashboards for this, but only as a service hosted by Thesys. Radium is self-hosted and end-to-end encrypted, so it needs its own implementation built on the open OpenUI language.

## What Changes

- Add a **Dashboards** built-in tool set (off by default, needs model tool support). With it, the chat model can create a dashboard from the conversation, edit it later, and read its current program.
- Dashboards are workspace items with their own list and page. Each one belongs to the chat it came from, shares that chat's audience (personal, shared or workspace), and is deleted with it. Programs are stored sealed under the chat's key.
- Opening or refreshing a dashboard runs its queries live as the viewer, with no model call. Queries can only call read-only tools. Mutations call write tools, and only after the viewer approves each click.
- An edit patches the dashboard by statement name and saves a new revision. A failed edit leaves the dashboard unchanged. Earlier revisions can be restored.
- Out of scope: Thesys Cloud and `@openuidev/server`, a separate dashboard-builder model, scheduled refresh or alerts, Worker tools as data sources, exporting dashboards, and sharing a dashboard more widely than its chat.

## Capabilities

### New Capabilities

- `dashboards`: saved OpenUI programs with live read-only queries, approved mutations, revisions, listing and audience rules.

### Modified Capabilities

- `chatroom`: the Dashboards tool set, its model guidance, and the dashboard card shown in a reply.

## Impact

- `packages/contracts`: dashboard schemas, the tool set id, and query and mutation inputs.
- `packages/platform`: tables for dashboards and revisions, and a migration.
- `packages/chatroom`: the dashboard tools and guidance, validation that admits `Query` and `Mutation`, a query/mutation procedure that runs workspace MCP tools as the viewer, and approvals.
- `apps/web`: the dashboard page and list, the renderer's tool provider, the approval dialog, and the reply card.
- `@openuidev/lang-core` 1.3.0 and `@openuidev/react-lang` 1.3.0 already include the needed APIs: `Query`/`Mutation` prompting, `mergeStatements` and `toolProvider`. No hosted service or new runtime dependency is required.
- Builds on `add-openui-intelligent-ui`, which adds the Rich UI render mode and the component library.
