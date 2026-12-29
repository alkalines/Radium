# Proposal

## Why

Rich UI replies are snapshots: once a reply ends, its chart can't refresh, and its numbers are only as current as the turn that wrote them. People want to keep views they check regularly, such as sales, incidents or usage, open them again with live data without asking the model each time, and show them to others without sharing the conversation behind them. OpenUI now offers Dashboards for this, but only as a service hosted by Thesys. Radium is self-hosted and end-to-end encrypted, so it needs its own implementation built on the open OpenUI language.

## What Changes

- Add a **Dashboards** section to Home, next to Playground and available to every member. `/dashboards` opens it, and `/dashboards/{id}` opens one dashboard in its own Tab.
- Add a **Dashboards** built-in tool set (off by default, needs model tool support). The model drafts and edits dashboards through Code Mode functions or `radium dashboards` virtual commands, the same two paths the Playground connectors use.
- The model only drafts. A dashboard exists once a person clicks **Save** on the draft's card in the reply, and that person becomes its creator.
- Dashboard requests use the draft card rather than an inline Rich UI reply. Calculators, simulations and labeled demos can be saved without MCP. Saving keeps the program, not later input changes.
- Add a **Permission policy** page to the workspace's chat settings, where each person chooses, for their own messages in that workspace, whether creating and editing dashboards is **Ask first** (default) or **Allow automatically**. Allowing never shares or unlocks a dashboard, never approves its write actions, and still asks before an agent uses a saved dashboard in a chat other people can open.
- Each dashboard has its own audience, separate from any chat: Personal (default), Shared with picked people, or Workspace. Programs and titles are sealed under the dashboard's own key.
- A chat's model must ask before it touches a saved dashboard. The first read or edit pauses the reply with **Allow once**, **Always allow in this chat** or **Deny**, answered by the person who sent the message, who must manage the dashboard. Any number of chats can be allowed, managers can remove one at any time, and locking a dashboard refuses every model without asking.
- Opening or refreshing a dashboard runs its queries live as the viewer, with no model call. Queries can only call read-only tools. Mutations call write tools, and only after the viewer approves each click.
- An edit patches the dashboard by statement name and saves a new revision. A failed edit leaves the dashboard unchanged. Managers can restore earlier revisions.
- Each dashboard has a **History** of when it was created, edited, renamed or restored, by whom, and from which chat. The chat's ID stays after the chat is deleted, and links to the chat while the reader can open it. No chat content is copied.
- Managers can turn a dashboard off and on, rename it, change its access and delete it, from its page or from a **Dashboards** page in Workspace settings. The settings page never reveals a dashboard its viewer cannot open.
- Out of scope: public links and frozen public snapshots, people other than the creator and workspace owner as managers, letting the model search for dashboards it was not given, Thesys Cloud and `@openuidev/server`, a separate dashboard-builder model, scheduled refresh or alerts, Worker tools as data sources, agent (ACP) sessions and subagents as dashboard authors, and exporting dashboards.

## Capabilities

### New Capabilities

- `dashboards`: saved OpenUI programs with their own audience and per-chat agent permission, live read-only queries, approved mutations, revisions, listing and management.

### Modified Capabilities

- `chatroom`: the Dashboards tool set, its Code Mode and virtual command paths, its permission prompt, the Permission policy settings page, its system skill, and the draft card shown in a reply.
- `interface-design`: Home's side column gains the Dashboards item and records the existing Playground item.

## Impact

- `packages/contracts`: dashboard, key, draft, permission, query and mutation schemas, the tool set id, the allowed dashboards a turn request carries, and a dashboard kind of Code Mode prompt.
- `packages/crypto`: signed statements for dashboard key epochs, with their own labels.
- `packages/platform`: tables for dashboards, members, chat permissions, permission policies, keys, wraps and revisions, and a migration.
- `packages/chatroom`: the dashboards domain, the tool functions and commands, validation that admits `Query` and `Mutation`, a query/mutation procedure that runs workspace MCP tools as the viewer, and approvals. Its existing `workspace.member-removed` job handler also revokes dashboard access. No new job, topic or port.
- `apps/web`: the Home section, the dashboard Tab, the draft card, the permission prompt, access controls, the Dashboards and Permission policy settings pages, the renderer's tool provider, and key creation, rotation and rewrapping.
- `@openuidev/lang-core` 1.3.0 and `@openuidev/react-lang` 1.3.0 already include the needed APIs: `Query`/`Mutation` prompting, `mergeStatements` and `toolProvider`. No hosted service or new runtime dependency is required.
- Builds on `add-openui-intelligent-ui`, which adds the Rich UI render mode and the component library.
