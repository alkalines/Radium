# Design

## Context

See proposal.md for the motivation. The behavior is in `specs/dashboards/spec.md` and `specs/chatroom/spec.md`.

Starting points:

- **Rich UI today.** `add-openui-intelligent-ui` renders validated `openui-lang` fences inside replies with `@openuidev/intelligent-ui-library` 0.0.6, as reply version 3 (`apps/web/src/components/session/openui-intelligent.tsx`). Images go through Radium's image proxy, links need confirmation, and `HtmlView` sits behind a workspace switch. The server validates fences without executing them (`packages/chatroom/src/tools/openui-validation.ts`). Programs cannot fetch or call tools. The installed packages already contain everything dashboards need:
  - `Query()`, `Mutation()` and `@Run` prompting through `generateSystemPrompt({ toolCalls, tools, editMode })`;
  - `mergeStatements(existing, patch, rootId)` for edits;
  - the Renderer's `toolProvider` prop, which runs queries.
- **Upstream Dashboards.** They are a hosted product: `@openuidev/server`, `OpenUIClient` against `api.thesys.dev` with a `THESYS_API_KEY`, a separate dashboard model, and cloud storage and sharing ([how it works](https://www.openui.com/docs/dashboards/how-it-works), [authentication](https://www.openui.com/docs/dashboards/authentication)). Radium's project rules forbid required hosted services, so we copy the behavior and not the service. Upstream best practices still apply:
  - describe intent, not structure, when asking for a dashboard;
  - start with key-figure cards;
  - wire every filter into its queries;
  - edit one change at a time ([best practices](https://www.openui.com/docs/dashboards/best-practices)).
- **Chats are end-to-end encrypted.** There are no plaintext title, queue or message columns (`openspec/specs/e2ee/spec.md`). The server seals a reply to the turn's `recipientKey`, and readers open it with the chat key.
- **Tools.** Workspace MCP servers are reached through `packages/chatroom/src/tools/runtime.ts` (`createMCPClient`), selected per workspace default or chat override. Code Mode already has an approval flow for calls a user must accept.

## Goals / Non-Goals

**Goals:**

- Keep the data model small enough to land in a few sessions.
- Never add authority: a dashboard can do no more than its viewer could do from a chat.
- Reuse the Rich UI library, validator and renderer, so dashboards and replies look and behave alike.

**Non-Goals:**

- Scheduled refresh, alerts, cached results or background polling.
- Worker tools as data sources.
- A component library made only for dashboards. Evaluating `@openuidev/dashboard-library` is a later step.

## Decisions

### Self-hosted engine on the open language

The chat model writes the program itself, as the input of a `dashboard_create` or `dashboard_edit` tool call. The server validates it, runs each query once to check it, and seals it. Validation or trial errors go back to the model as the tool result, so the existing step loop repairs the program without a second model or a hosted service.

Rejected alternatives:

- **Thesys Cloud:** a required hosted service with a third-party key, and plaintext programs stored off-site.
- **A separate builder model:** extra cost and configuration for little gain over the chat model's own step loop.

### Storage follows the origin chat

Two tables:

- `dashboards`: `id`, `workspace_id`, `chat_id` (cascades on delete), `created_by`, `created_at`, `updated_at`, and the latest revision number.
- `dashboard_revisions`: `dashboard_id`, `revision`, `key_epoch`, sealed `{ title, program }` and `created_at`.

Programs are sealed to the chat key, with AAD bound to the dashboard id and revision, the same way the turn seals a reply to its `recipientKey`. Readers decrypt with keys they already hold for the chat. Visibility reuses the chat access predicate (`authorizeChat`), so the list is the dashboards of the chats the user can see.

We rejected giving each dashboard its own key and grants. It would duplicate the whole E2EE roster for a feature whose audience is already the chat's.

### Queries and mutations run through one procedure

The web renderer's `toolProvider` maps each tool name to a call to `dashboards.run({ dashboard, server, tool, args, kind })`. For every call, the server:

1. Authorizes the viewer for the dashboard's chat.
2. Resolves the MCP server among the workspace's servers.
3. Lists its tools.
4. For `query`, requires the tool's `readOnlyHint` annotation.
5. Treats `args` as untrusted input to that tool.

Mutations need an approval token. The approval dialog asks the viewer to approve the call, which shows the tool and its arguments. The server issues a single-use token bound to the viewer, dashboard, tool and a hash of the arguments, stored in Valkey with a short TTL and taken with `GETDEL`. That matches how Code Mode interactions are answered.

The server stores no query results. Each viewer has a concurrency cap and a rate limit in Valkey, so opening a dashboard cannot flood an MCP server.

The server cannot read sealed programs, so it does not check that a call appears in the program. Instead, every call is authorized as if the viewer ran that tool from a chat. That is the security boundary upstream recommends too: "The browser can call any of your data tools with any arguments" ([connect data](https://www.openui.com/docs/dashboards/create/connect-data)).

### Prompting and validation

When the tool set is enabled, its guidance is generated with `generateSystemPrompt({ toolCalls: true, bindings: true, editMode: true, tools })`. `tools` describes the selected MCP servers' tools as `server.tool` names: read-only tools for `Query`, others for `Mutation`.

The validator gains a dashboard mode. It admits `Query`, `Mutation`, `@Run` and the filter builtins only for tools in that list, and it rejects a `Query` on a write tool. Chat replies keep the current stricter mode, so Rich UI fences still cannot fetch.

Edits merge with `mergeStatements` before validation. An invalid merge saves nothing.

### UI

- **Routes:** `/dashboards` lists dashboards and `/dashboards/$id` shows one, using the Session's renderer styling at full width.
- **Reply card:** a tool result in a reply renders as a card with the title and an "Open dashboard" link.
- **Page controls:** a refresh button, a revisions menu where managers can restore, and an origin-chat link.
- **Errors:** a per-query error boundary replaces only the components that depend on the failed query.

## Risks / Trade-offs

- **Missing read-only annotations.** Many MCP servers don't set `readOnlyHint`, so their tools can't be queried. Mitigation: guidance tells the model that only annotated tools can be queried. A later change may let owners mark tools read-only.
- **Load and cost on every open.** Each open runs every query against third-party servers. Mitigation: per-viewer caps, no background polling, and refresh only when asked.
- **Workspace credentials reach members.** Shared and workspace chats let members run the workspace's MCP tools through someone else's dashboard. This is the same as members using those servers in chats. The tool set stays off by default, and mutations always need approval.
- **Rekeying.** After a chat rekey, old revisions keep their epoch and stay readable to current members through existing capsules, the same as messages. A removed member loses access with the chat.
- **Upstream drift.** Prompt sections and `mergeStatements` semantics come from lang-core. Pin the version, and keep the dashboard prompt tests and validator tests next to the Rich UI ones.

## Migration Plan

One additive migration creates both tables. Nothing existing changes. Rolling back means dropping the tables and the tool set id. Selections that still store `dashboards` ignore it, because unknown ids are already dropped when a selection resolves.

## Open Questions

- Whether `@ai-sdk/mcp` surfaces tool annotations directly or needs the raw `tools/list` result. Check this in task 3.1. Either way it doesn't change the specs.
- Which Intelligent UI inputs suit dashboard filters. `Select`, `SegmentedControl` and `DatePicker` exist; check that date-range filtering fits `@Between` and `@Bucket`. Decide in task 4.2.
