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
- **Chats are end-to-end encrypted.** There are no plaintext title, queue or message columns (`openspec/specs/e2ee/spec.md`). The server never holds a chat seed. The browser sends the history in plaintext with each turn, and the server seals the reply to the turn's `recipientKey`. Key epochs are signed by the browser of a person with an unlocked identity and bound to the chat id and audience (`packages/chatroom/src/chats/keys.ts`).
- **Playground.** The `radium` tool set exposes one executor two ways: the `radium_bash` virtual command, which parses literal arguments and runs no shell, and the Code Mode namespace `tools.radium.*` (`packages/chatroom/src/tools/radium.ts`). A static system skill explains both. On Home it is a side-column item that swaps the content list, and it opens in a Window Tab.
- **Approvals.** Radium already pauses for a person in two ways. Direct Worker tools use the AI SDK's `toolApproval`: the reply ends at the call, the browser records the answer, and a new request continues the same reply. Its setting per tool may be a function of the call's input. Code Mode calls wait inside the running program for up to three minutes: the turn opens a prompt in Valkey and polls for the answer (`packages/chatroom/src/tools/interactions.ts`).
- **MCP tools.** Workspace MCP servers are reached through `packages/chatroom/src/tools/runtime.ts` (`createMCPClient`). `@ai-sdk/mcp` types tool annotations, including `readOnlyHint`, and documents them as untrusted unless the server itself is trusted.

## Goals / Non-Goals

**Goals:**

- A dashboard can be shared without its chat.
- No model can publish anything, or touch a saved dashboard before a person who manages it allows that chat.
- Never add authority: a dashboard can do no more than its viewer could do from a chat.
- Drafting takes one model step when Code Mode is on.
- Reuse the Rich UI library, validator and renderer, the Playground's tool shape, and the chat key rules.

**Non-Goals:**

- Public links. Live queries use the workspace's MCP credentials, so an anonymous visitor would spend them. A frozen public snapshot is a separate change.
- Extra managers or per-person edit rights beyond creator and workspace owner.
- Scheduled refresh, alerts, cached results or background polling.
- Worker tools as data sources, and ACP sessions or subagents as authors.
- A component library made only for dashboards. Evaluating `@openuidev/dashboard-library` is a later step.

## Decisions

### Two separate permissions: who sees it, and which chats' agents may touch it

The audience (`personal`, `shared`, `workspace`) controls people. Chat permissions control models. They are independent: a Workspace dashboard may have no allowed chat, and a Personal one may have five.

A model call on a saved dashboard needs all of these: the tool set is on, the sender manages the dashboard, the dashboard is on and not locked, and a permission covers this dashboard, chat, sender and reply. The server checks them on each call, as `turnConnectors` does for the connectors, because a turn can be long.

Reads need permission too, because a read puts the program in the conversation and sends it to the model's provider.

Permission belongs to a person and a chat, not to the chat alone. In a chat with several people, one manager's "always" must not let another person's message change the dashboard.

Rejected alternatives:

- **Audience follows the origin chat** (the first version of this plan). Sharing a dashboard would expose the conversation.
- **One connected chat** (the second version). It blocked normal work, such as starting a new session to change a dashboard, and moving the connection by hand was the only way around it. Its benefit, that two models can't overwrite each other, already comes from the revision check. Each revision records its source chat, which answers "which agent changed this?".
- **Allow the chat that drafted it automatically.** It saves one click, but adds an exception to the rule and grants edits the person never saw a question about.

### Asking without a dashboard tool

Dashboard calls live inside `radium_bash` and `execute`, so neither tool can simply be marked as needing approval. Each path decides per call:

- **Virtual command.** `toolApproval.radium_bash` is a function that parses the command. It returns `user-approval` only for `dashboards get` and `dashboards edit` on a dashboard the sender manages without a covering permission, and nothing for every other command.
- **Code Mode.** `CodeModeTool.interaction` is fixed per tool today. It becomes a value or a function of the input, and gains a `dashboard` kind next to `approval` and `question`. The program waits at that call and keeps its variables.

Both show one prompt component. The browser takes the title from the dashboard it decrypts itself, never from the model's text.

The answer is stored as a row, and that row is the authority. The browser calls `dashboards.answerChat({ dashboard, chat, reply, answer })`, which checks that the caller manages the dashboard and can open the chat, and only then answers the waiting call. When the call runs, the server looks for the row and ignores what the approval message claims, so a forged approval in the chat history allows nothing. "Once" and "deny" rows carry the reply's id, which stays the same when an approved reply continues in a new request. "Always" rows carry none.

The model learns a dashboard's id from a link in the message, from an earlier card in the chat, from `list` (dashboards always allowed here), or from **Edit in a chat** on the dashboard's page, which starts a New session with the link filled in. It cannot search other dashboards, because titles are sealed.

### The model drafts, a person saves

`create` returns a validated draft. The turn writes it to the reply's metadata, the way Rich UI repairs are stored (`repairer.metadata()`), so it is sealed with the reply and costs no history tokens. The reply card's Save button does the rest in the browser: it generates the dashboard key, signs the first epoch, wraps the seed for the chosen audience, seals revision 1 and calls `dashboards.create`.

This is needed for encryption as well as for control: only an unlocked browser can sign a key epoch. The browser also picks the dashboard's id, so the first key is already bound to it. A dashboard row stores the draft's id, unique per `(draft_id, user_id)`, which makes Save idempotent and lets the card show **Open** afterwards, also after a reload. Different people in a shared chat may each save their own copy.

An edit to an allowed dashboard needs no Save, because the server can seal to the dashboard's existing public key. Revisions make it reversible.

Save is the permission to create. A second prompt before drafting would protect nothing, because the draft is already written when `create` is called and exists nowhere outside the reply. `create` tells the model that the draft is unsaved, so it doesn't claim otherwise.

### A permission policy is the browser answering for you

The policy lives on its own page in Settings, `Permission policy` at `/chatroom/permissions`, next to Chat defaults. Unlike Chat defaults it is personal, so members can open it, as they can open Workers and Skills. It opens with "Applies to your messages in this workspace" and has a Dashboards group with two rows, `Create dashboards` and `Edit dashboards`, each `Ask first` or `Allow automatically`. Later features can add groups.

The server's rules don't change. Calls still pause, and the person's browser answers with Allow once through the same `dashboards.answerChat` call, handing over the decrypted program as usual. That is why the chat must be open on an unlocked device: without one, nobody can decrypt the dashboard for the turn or sign a new dashboard's key. It also means every check still applies, including the lock.

Because the policy covers every chat in the workspace, it does not answer read and edit prompts in chats with other readers. The person set it once, possibly long before joining that chat, and a read would show a private dashboard to everyone there. **Always allow in this chat** covers those chats one at a time, after the warning. Creating is not affected, because the draft was written in that chat already and the saved dashboard is Personal.

For drafts, the browser saves the last version when a reply finishes normally, not after each `create`, so a draft the model revises three times becomes one dashboard. A stopped or failed reply saves nothing. Only a reply the browser watched finishing is saved, never an older draft found in the history, so a dashboard the person deleted does not come back when they reopen the chat. In a chat with other readers, only the browser of the person who sent the message saves. Two open Tabs are safe because Save is idempotent per draft and person, and a browser lock lets only one of them answer a prompt.

Rejected alternatives:

- **A switch in each chat's `+` menu** (an earlier version of this plan). It hides a security choice among composing options and has to be repeated in every chat.
- **An owner setting in Chat defaults.** One person would decide that agents may change everyone's dashboards without asking.
- **A `Block` option.** Switching off the Dashboards tool set already does this for a chat or workspace, and the lock does it for a dashboard.

### An edit is a patch, a revision is a whole program

OpenUI programs are lists of named statements. `edit` sends only the statements that change, and `mergeStatements` in lang-core 1.3.0 applies them:

- the same name replaces the statement, and a new name adds one;
- `name = null` deletes one;
- statements that `root` no longer reaches are dropped, except `$` variables.

It is closer to a file edit than to a rewrite, but it matches names instead of text, so it can't fail because of whitespace or a moved line. A complete redesign is a patch that replaces everything. The dashboard is never deleted and recreated, so its link, audience and allowed chats survive.

Each revision stores the whole merged program, not the patch. Restore and open then need one decryption, and a revision never depends on an older one sealed under another key. At 64 KiB per program the extra storage is small.

### The history is the revision list

Creating, editing, renaming and restoring each write exactly one revision, so the action, person, time and chat are columns on that row, written in the same transaction as the change. No entry can be missing or describe a change that didn't happen.

These columns are plaintext, unlike the program and title. The server already knows all of them when it handles the request. On a save, the server checks that the person can open the chat they name before recording it.

The history procedure returns every chat ID, and marks the ones the reader can open using the existing chat access rule. A deleted chat and someone else's private chat both come back unmarked, so the history doesn't reveal which it is.

Rejected alternatives:

- **A separate audit table.** It would repeat the revision rows and could disagree with them.
- **The instance audit log.** It records what instance admins do, and dashboard managers can't read it.

### Edits need the program from the browser

The server cannot open a saved program, so the sender's browser provides it, decrypted like the message history, as `{ id, revision, title, program, recipientKey }`. It arrives in one of three ways:

- **Always allowed:** every turn request in the chat carries the dashboards that person always allowed there.
- **Virtual command after a prompt:** the request that continues the reply carries the dashboard just allowed.
- **Code Mode after a prompt:** the answer carries it. The turn is still running, so the answer passes through Valkey. The turn creates a one-time key pair, the prompt includes the public key, and the browser seals the program to it. Valkey never holds a plaintext program, and the private key never leaves the turn's memory.

The server drops entries that fail the permission check, merges with `mergeStatements`, validates, and seals the result to that `recipientKey` after checking that it is still the current bound key. The write requires the stored latest revision to equal the one the edit started from, and otherwise returns a conflict to the model. Later edits in the same turn start from the revision the turn just wrote.

Limits: 64 KiB per program and 10 always-allowed dashboards per person and chat, which stay well inside the 16 MiB turn request limit. At the limit the prompt offers only Allow once and Deny.

Unsaved drafts are read back from the reply metadata already in the request and need no permission. An edit that names a draft the sender has since saved applies to the saved dashboard, and asks like any other.

### Own keys, same rules as chats

Tables, in `packages/platform`:

- `dashboards`: `id`, `workspace_id`, `user_id` (creator, cascades), `scope`, `draft_id`, `enabled`, `agents_locked`, `e2ee_id`, `key_epoch`, `rekey`, `latest_revision`, `created_at`, `updated_at`.
- `dashboard_members`: picked people of Shared dashboards.
- `dashboard_chat_permissions`: `dashboard_id`, `chat_id`, `user_id` (all cascade), `allowed`, `reply_id` (null means always), `created_at`, unique per dashboard, chat and user. A new answer replaces the old one, so rows for finished replies never pile up. Locking deletes a dashboard's rows.
- `permission_policies`: `workspace_id`, `user_id` (both cascade, primary key together), `create_dashboards` and `edit_dashboards` (`ask` or `allow`). No row means `ask` for both.
- `e2ee_dashboard_keys` and `e2ee_dashboard_key_wraps`: the same shape as the chat key tables.
- `dashboard_revisions`: `dashboard_id`, `revision`, `key_epoch`, sealed title, sealed program, `action` (`create`, `edit`, `rename`, `restore`), `user_id` (`ON DELETE SET NULL`), `chat_id`, `created_at`. Title and program are two boxes so lists can show titles without fetching programs. `chat_id` is plain text without a foreign key, like `target_id` in `admin_audit_events`, so deleting a chat leaves it in place.

The rules are the chat rules: an audience change starts a new epoch bound to the next audience, widening also wraps earlier epochs for the added readers, narrowing from Workspace deletes the workspace wraps, and a removed workspace member flags `rekey`. Shared validation moves out of `chats/keys.ts` into a helper used by both, rather than being copied. Dashboard epochs get their own signed-statement labels and AAD table names in `packages/crypto`, so a chat key can never be presented as a dashboard key.

A rotation reseals the latest revision under the new epoch in the same transaction, so every reader needs only the current key to open the page. Earlier revisions are served to managers only.

The browser work that already runs for chats after a workspace key rotation (`rewrapWorkspace`) also covers dashboard wraps.

Rejected alternatives:

- **Seal under the chat's key:** the audience could not differ from the chat's.
- **Seal Workspace dashboards under the workspace member key and others per person:** two mechanisms, and every audience change would cross between them.

### One executor, two ways to call it

The operations are `guide`, `list`, `get`, `create` and `edit`:

```js title="Code Mode"
const issues = await tools.github.list_issues({ state: "open" });
// ...inspect the shape of `issues`, then write the program against the same tool
return await tools.dashboards.create({ title: "Open incidents", program: `...` });
```

```text title="radium_bash"
radium dashboards create --title "Open incidents" --program '...'
```

Code Mode is the preferred path. The model can look at real data, write the program and create the draft in one `execute` call, and the program is a template literal instead of a string escaped twice. The virtual command covers workspaces with Code Mode off. Its parser gains the `dashboards` group with `--id`, `--title`, `--program` and `--patch`. Programs use `$` for bindings, which the parser accepts only inside single quotes, so the skill's examples use single quotes.

`tools.dashboards` is its own namespace next to `tools.radium`. `radium_bash` is registered when either tool set is on, and accepts only the commands of the sets that are on.

The Rich UI instructions distinguish an explicitly inline view from a request for a dashboard. Both tool descriptions and the bundled skill route dashboard requests through `guide` and `create`. Only `guide` includes the component reference. It includes the live tool workflow only when the turn has MCP tools, using the same `server.tool` names as Code Mode. A self-contained program follows the same validation and draft path with no trial queries. Inferring drafts from chat fences would turn ordinary visual replies into unintended save prompts.

We rejected separate `dashboard_create` and `dashboard_edit` direct tools. They would add three or more definitions to every turn and a third way to do the same thing.

### Validation

The validator gains a dashboard mode. It admits `Query`, `Mutation`, `@Run` and the filter builtins only for tools the turn lists, and rejects a `Query` on a write tool. `create` and `edit` then run each query once, with the filters' default values, over the turn's open MCP connections. Errors go back as the call's result, so the existing step loop repairs the program without a second model. Chat replies keep the current stricter mode, so Rich UI fences still cannot fetch.

### Queries and mutations run through one procedure

The web renderer's `toolProvider` maps each tool name to a call to `dashboards.run`. For every call, the server:

1. Authorizes the viewer for the dashboard and checks that it is on.
2. Resolves the MCP server among the workspace's servers. Their names are numbered over the whole workspace, not over a chat's selection, so a saved program means the same server for every viewer.
3. Lists its tools.
4. For `query`, requires the tool's `readOnlyHint` annotation.
5. Treats `args` as untrusted input to that tool.

Mutations need an approval token. The approval dialog asks the viewer to approve the call, which shows the tool and its arguments. The server issues a single-use token bound to the viewer, dashboard, tool and a hash of the arguments, stored in Valkey with a short TTL and taken with `GETDEL`.

The server stores no query results. Each viewer may run 6 calls at once and 120 per minute, counted in Valkey, so opening a dashboard cannot flood an MCP server. The web client holds back calls over the first limit instead of failing them.

The server cannot read sealed programs, so it does not check that a call appears in the program. Instead, every call is authorized as if the viewer ran that tool from a chat. That is the security boundary upstream recommends too: "The browser can call any of your data tools with any arguments" ([connect data](https://www.openui.com/docs/dashboards/create/connect-data)).

### UI

- **Home:** a `Dashboards` item in the side column, directly under Playground. Unlike Playground it is not owner-only. Selecting it swaps the content list, as Playground does, and reuses Home's search. `/dashboards` is a Home route with that item selected, so the section has a shareable address.
- **Dashboard Tab:** `/dashboards/$id` opens a Window Tab of kind `dashboard`, one per dashboard. The header has the title, audience, Refresh, and a `…` menu for managers: Edit in a chat, Rename, Access, History, Turn off, Delete.
- **History:** newest first, one row per revision: what happened, who, when, the source chat, and Restore. The chat shows as its title with a link when the reader can open it, and as its ID otherwise.
- **Access dialog:** the audience choice with the member picker from the chat's visibility menu. Below it, `Agents`: `Ask first` or `Locked`, then the always-allowed chats with who allowed each and Remove, and a note that permission policies still apply after a removal but not after a lock. A chat the manager can't open shows as "A chat you can't open", still with Remove.
- **Permission prompt:** in the Session's existing approval area: the dashboard's title, what the agent wants (read or change), Allow once, Always allow in this chat, and Deny, plus the warning when the chat has other readers.
- **Draft card:** title, data sources, audience choice (Personal by default) and Save. After saving it becomes title plus Open.
- **Settings:** a `Dashboards` entry among the workspace's Chatroom sections, at `/chatroom/dashboards`, with the same actions per row.
- **Errors:** a failed query's error replaces only the components that read it directly. A container that also holds other components keeps showing them.
- **Refresh** runs every query again and keeps the filters.

## Dependency direction

The dashboards domain lives in `packages/chatroom/src/dashboards/` and depends on `platform`, `contracts` and `packages/crypto`. `packages/platform` owns the tables and does not import Chatroom. There is no new port, job or topic: member removal extends the existing `workspace.member-removed` handler, and changes are announced with the existing live invalidations.

## How existing behavior is preserved

- Sharing key validation between chats and dashboards must leave every existing chat key test unchanged and passing.
- Rich UI replies keep the strict validator mode, proven by the existing validation and repair tests.
- `radium list` and the connector commands keep their parsing and results, proven by the existing Radium tool tests.
- Worker approvals and `question` prompts in Code Mode keep their fixed interaction kinds, proven by the existing runtime and interaction tests.

## Risks / Trade-offs

- **Key handling is the largest part of this change.** Mitigation: move the chat rules into shared helpers first, as a separate step with no behavior change, and add tables on top.
- **Missing read-only annotations.** Many MCP servers don't set `readOnlyHint`, so their tools can't be queried. Mitigation: `guide` lists only what can be queried. A later change may let owners mark tools read-only.
- **A server can mislabel a write tool as read-only.** The hint is the server's own claim. The workspace owner chooses the servers, and members can already call the same tools from chats.
- **Workspace credentials reach viewers.** Anyone in a dashboard's audience runs the workspace's MCP tools. This matches using those servers in chats. The tool set stays off by default, and mutations always need approval.
- **Load on every open.** Each open runs every query. Mitigation: per-viewer caps, no background polling, and refresh only when asked.
- **A removed person may keep what they already saw.** Revisions they opened before removal can't be recalled, the same as messages. New revisions use a new key, and the server refuses their queries at once.
- **A shared chat can expose a private dashboard.** Whatever the model reads becomes part of the reply, which every reader of the chat can open. Mitigation: the prompt warns about it. Removing the permission later does not erase what the reply already shows.
- **An unattended Code Mode program loses its edit.** The prompt expires after three minutes, like every Code Mode prompt, and the call is refused. The person can ask again.
- **Allow automatically lets injected text change dashboards.** A tool result could talk the model into a bad edit that nobody reviews, in any of the person's private chats. Mitigation: Ask first is the default, sharing and write actions still need a click, every edit is a revision that can be restored, and the lock stops it.
- **Upstream drift.** Prompt sections and `mergeStatements` semantics come from lang-core. Pin the version, and keep the dashboard prompt and validator tests next to the Rich UI ones.

## Migration Plan

One additive migration creates the tables. Nothing existing changes. Rolling back means dropping the tables and the tool set id. Selections that still store `dashboards` ignore it, because unknown ids are already dropped when a selection resolves.

## Decided during implementation

- **Filter components.** `Select`, `SegmentedControl` and `DatePicker`, each with a `$binding` as its first argument. Date ranges go through `@Between` and `@Bucket` in the program, so no dashboard-only component is needed.
- **What a program may not use.** The automatic refresh interval of `Query` and `@ToAssistant` are refused: nothing polls in the background, and a dashboard has no chat to write to.
- **A tool used both as `Query` and as `Mutation`** in one program is run as a query, so it must be read-only.
- **Only `error` parts of the stream mark a reply as failed.** A refused draft or a locked dashboard is a failed tool call, which the model handles in the same reply. Before, a failed direct tool call marked the whole reply as failed.
