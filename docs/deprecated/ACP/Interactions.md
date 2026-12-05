# ACP In Chatroom

Status: **implemented.** Overview: [ACP Agents](../ACP.md). Code: `apps/web/src/components/session/acp/` — `useAcpSession` (subscriptions and actions), `view-model.ts` (items → messages, RunState), `acp-session-screen.tsx`, the permission/elicitation prompts, config controls and ACP tool renderers; frames are folded by `packages/backend/src/acp/fold.ts`. `SessionScreen` renders `AcpSessionScreen` for chats whose `GetChat.agent` is set.

An ACP Session uses the same Composer, `ModelPicker`, Tools trigger,
`SessionWorkerControl`, `ContextUsage`, Trace Steps, Approval prompt, Question
prompt, Todo panel and Run state as the built-in agent. Only the data source
differs: `useAcpSession(chat)` builds the view from frames, `acp_sessions` and
`acp_interactions` instead of `useChat` over `POST /api/aisdk/chat`.

```mermaid
flowchart LR
    subgraph ACP["ACP v1 (on the Worker)"]
        U1["agent_message_chunk"]
        U2["agent_thought_chunk"]
        U3["tool_call / tool_call_update"]
        U4["plan"]
        U5["session/request_permission"]
        U6["elicitation/create"]
        U7["available_commands_update"]
        U8["config_option_update<br/>current_mode_update"]
        U9["usage_update"]
        U10["session_info_update"]
        U11["prompt response stopReason"]
    end
    subgraph UI["Chatroom component"]
        C1["Assistant text (Markdown)"]
        C2["Reasoning Step"]
        C3["Tool Step (Trace)"]
        C4["TodoPanel"]
        C5["ApprovalPrompt"]
        C6["QuestionPrompt / URL prompt"]
        C7["Composer / autocomplete"]
        C8["Model, Reasoning, Mode controls"]
        C9["Context meter + cost"]
        C10["Title"]
        C11["RunState + RunInterruptionCard"]
    end
    U1 --> C1
    U2 --> C2
    U3 --> C3
    U4 --> C4
    U5 --> C5
    U6 --> C6
    U7 --> C7
    U8 --> C8
    U9 --> C9
    U10 --> C10
    U11 --> C11
```

## Loading And Visibility

A Session is **visible** when its Radium Tab is active and the browser tab is
visible (`document.visibilityState`). Many Tabs and devices can view one Session;
each pays only for what it shows.

| Subscription                                                                     | Mounted, not visible                     | Visible                                       |
| -------------------------------------------------------------------------------- | ---------------------------------------- | --------------------------------------------- |
| `aisdk.GetChat`, `acp.GetSession` (quiet metadata: title, status, config, usage) | Yes, drives the Tab's title and RunState | Yes                                           |
| `chatroom.Watch` heartbeat                                                       | No                                       | On becoming visible, then every 60 s          |
| `chatroom.LiveFrames`                                                            | No                                       | Yes, from the folded timeline's next sequence |
| `acp.OpenInteractions`, `acp.WorkerStatus`                                       | No                                       | Yes                                           |

- Content subscriptions use Convex's own `useQueries`, so they end as soon as the
  Session is hidden (TanStack Query would keep them alive until its cache GC).
- The folded timeline stays in memory while hidden. Returning resubscribes from its
  next sequence; frames stay warm for five minutes after the last heartbeat, so a
  short absence costs only the missed frames.
- A Session that went cold meanwhile is warmed again by the heartbeat and starts a
  new epoch; the client replaces its content with the new snapshot. Older pages are
  kept across an epoch switch only when the switch happened while the Tab was
  following the stream live (a size rollover).
- `LiveFrames.fromSeq` moves past every applied batch, so each re-run reads only
  new frames ([Transport](Transport.md#frames)).
- `acp.WorkerStatus` (Worker name and last heartbeat) drives the `Worker offline`
  badge and the "Content lives on <Worker>" state; it wakes on every Worker
  heartbeat, which is why only visible Sessions subscribe.

## View Model

`useAcpSession` turns timeline items into the message shapes
`session-message.tsx` already renders: `user` items become user turns, and
`agent`, `thought` and `tool` items between two user items become one assistant
turn with text, reasoning and tool parts. Tool items use the AI SDK
`dynamic-tool` part shape with the ACP kind as tool name, so Trace, Steps and
`tool-parts.ts` keep one rendering path; `tool-step.tsx` gains renderers per ACP
kind. Components never read ACP types directly.

The assistant footer shows the agent name (`message-actions.tsx` already has
`agentName`) and the selected model option's name. Actions hidden for ACP are
listed in [Sessions](Sessions.md#unsupported-chatroom-actions).

## Tool Steps

| ACP kind         | Trace line                              | Body                                           |
| ---------------- | --------------------------------------- | ---------------------------------------------- |
| `read`           | Read + path from `locations`            | `content` text, numbered when it is code       |
| `edit`           | Edit + path, `+added −removed`          | `diff` content as per-file diffs (`CodeBlock`) |
| `delete`, `move` | Delete / Move + path(s)                 | Content, if any                                |
| `search`         | Search + title                          | Content                                        |
| `execute`        | Run + command (from title or raw input) | Text content as `TerminalLog`                  |
| `fetch`          | Fetch + URL                             | Content                                        |
| `think`          | Title                                   | Rendered like a reasoning Step                 |
| `switch_mode`    | Title                                   | Marker only                                    |
| `other`          | Title                                   | Content, else raw input/output as JSON         |

| ACP status                | RunState                                                     |
| ------------------------- | ------------------------------------------------------------ |
| `pending`                 | `queued`                                                     |
| `in_progress`             | `executing`                                                  |
| `completed`               | `succeeded`                                                  |
| `failed`                  | `failed`                                                     |
| open after its turn ended | `failed` on a turn error or failed Session, else `cancelled` |

`locations` show as Machine text paths. `terminal` content only appears if Radium
advertises the terminal capability, which it does not initially.

## Permissions

`session/request_permission` opens the existing `ApprovalPrompt` in the
Composer's place with the tool call's title and content (diff or command), and
buttons built from the agent's options:

| Option kind     | Button                 |
| --------------- | ---------------------- |
| `allow_once`    | Approve (⌘/Ctrl+Enter) |
| `allow_always`  | Always allow           |
| `reject_once`   | Reject (Esc)           |
| `reject_always` | Always reject          |

Option `name`s from the agent are the button labels; kinds only choose
placement and shortcuts. ACP has no rejection reason, so `Reject with reason` is
hidden: the user can send a message after rejecting. The agent remembers
`allow_always`/`reject_always`; Radium does not keep its own allow-list for ACP.
Several open requests are answered one at a time (`1 of N`).

## Questions (Elicitation)

`elicitation/create` replaces the built-in `question` tool. The prompt names the
requesting agent, as ACP requires.

**Form mode** renders the shadcn `Questionnaire` through `QuestionPrompt`, one
schema property per question:

| Schema property                | Question                                |
| ------------------------------ | --------------------------------------- |
| `string` with `enum` / `oneOf` | Single choice (option titles as labels) |
| `array` of enum                | Multiple choice                         |
| `boolean`                      | Yes / No                                |
| `string`, `number`, `integer`  | `Type your own answer…` only, validated |

`title` is the header, `description` (or the request `message` for the first
question) the question. Defaults are pre-selected, required properties cannot be
skipped, and the user reviews answers before Submit. Submit → `accept` with
content; Dismiss (Esc, unless typing in a field or composing with an IME) →
`cancel`; an explicit Decline → `decline`. The server validates content against
the stored schema before the Worker relays it.

**URL mode** shows a Composer-shaped card with the message and the full URL,
the parsed host emphasized, userinfo (`user@`) flagged apart from it, and
Punycode flagged. Open launches it in a new browsing context (`noopener`) and
answers `accept`; nothing is prefetched. `elicitation/complete` closes the card
if it is still open.

Agents that never send elicitations (some ask in plain text instead) simply
continue in text; Radium does not inject its own `question` tool into ACP
agents.

## Plans

The latest `plan` item feeds `TodoPanel` unchanged: entry `content` and `status`
(`pending`, `in_progress`, `completed`) match `todo_write`. Priority is not
shown. Each `plan` update replaces the list, like `todo_write`.

## Composer

- **Model menu** comes from the agent's config options
  ([Sessions](Sessions.md#config-model-and-mode)) in the shared `ModelPicker`,
  in drafts and Sessions alike. Rows read like the built-in harness: lab logo
  (a neutral model tile when the lab is unknown) and `Lab: Model`, the lab
  inferred from the model ID (`session/acp/model-author.ts`). Agents that route
  models through their own providers (OpenCode's `provider/model` values) list
  each model once: choices whose last ID segment matches (ignoring case, `.`
  versus `-` and a `-YYYYMMDD` date) become one row with those providers'
  logos, and the footer's **Provider** selector picks which choice is sent, like
  the Gateway picker. Alias IDs join that row when the lab and display name match
  and no provider repeats (OpenCode's Claude Agent sends `claude-agent/haiku` as
  `Haiku 5.5`, the same model as `claude-haiku-5.5`); a `(latest)` note is dropped
  from the shown name. Provider IDs show as names (`components/models/provider-names.ts`,
  models.dev names; unknown IDs title-cased), and `claude-agent` uses the ACP
  registry's Claude Agent mark. Models list alphabetically by
  `Lab: Model` and pin like Gateway models: pins are the user's model
  preferences stored as `acp:<agentId>:<model>`, so they are per agent and never
  collide with Gateway slugs (no hidden list or `Manage models`). The footer
  also holds **Mode** (the agent's `modes` or its
  `mode` option), **Reasoning** (the `thought_level` option) and **Options**
  (every other option, including `model_config`), so the whole agent surface is
  one menu; the trigger reads `Model Reasoning Mode`. Gateway service tiers,
  Pro/Normal presets and token budgets are hidden.
- **Tools:** the normal `ToolsDialog` trigger remains visible but disabled,
  explaining **The agent brings its own tools**. ACP does not substitute a
  separate tool picker.
- **Session corner:** the normal `SessionWorkerControl` displays the fixed
  Worker and agent, with no target-change action. `ContextUsage` displays the
  agent's used/size context snapshot, Radium's _Session estimate_ of the recorded
  turns at list prices (`agent_usage.GetChatCost`, subscribed only while the
  Session is on screen; Unknown while any turn is unpriced) and, beside it, the
  cost the agent reports in its own currency, never converted. Subscription
  agents report 0, which is why the estimate always shows.
- **Slash commands:** typing `/` lists `available_commands_update` entries with
  descriptions and input hints; the command is sent as ordinary prompt text.
- **Attachments (planned, not implemented; the attach control is disabled for
  ACP Sessions and prompts carry text and resource links only)** will follow
  `promptCapabilities`: images when `image`, audio when
  `audio`, text files as embedded resources when `embeddedContext`; otherwise
  the attach control is disabled with the reason. Uploads use the existing
  `chat_files` upload URL as transient files deleted once the Worker has
  delivered the prompt.
- **Stop** sends `cancel`; the turn ends when the agent answers the prompt with
  `cancelled`.
- **Send while running** is disabled; Stop first.

## Run State

Mapped once in `useAcpSession`:

| Backend state                                    | RunState    |
| ------------------------------------------------ | ----------- |
| `starting`, prompt command not yet claimed       | `queued`    |
| `running`, latest item is a streaming `thought`  | `thinking`  |
| `running`, latest item is streaming `agent` text | `streaming` |
| `running`, a `tool` item is `in_progress`        | `executing` |
| `awaiting`                                       | `awaiting`  |
| `idle` after `end_turn`                          | `succeeded` |
| `idle` after `cancelled`                         | `cancelled` |
| `failed`                                         | `failed`    |

A Worker that goes offline (presence older than 60 s) during a turn keeps the
last state; the turn becomes `failed` only when the Worker reports it lost or
restarts. While the Worker is offline the Session shows **`<Worker>` is
offline** above the Composer (with when it was last seen): during a turn, that
the turn continues if the Worker reconnects and fails if it restarted;
otherwise, that the Session continues once it is back. Content already in the
Tab stays readable; sending and the Model menu are disabled. With no content
loaded yet, the conversation area explains that the content lives on that
Worker and appears once it is online.

Stop reasons and failures surface on `RunInterruptionCard`:

| Cause                                   | Card                                               |
| --------------------------------------- | -------------------------------------------------- |
| `max_tokens`                            | Request failed: output limit reached               |
| `max_turn_requests`                     | Request failed: the agent's turn limit was reached |
| `refusal`                               | Request failed: the model refused                  |
| `auth_required`                         | Sign in to the agent (action)                      |
| Agent process exited / Worker restarted | Request failed with the reason                     |
| `cancelled`                             | Interrupted                                        |

## Notifications

Worker lifecycle reports (`updateSession`, `src/acp/lifecycle.ts`) and
`openInteraction` (`src/acp/interactions.ts`) call `notify`
(`src/notifications/notify.ts`) for the user who sent the prompt
(`acp_sessions.turn_by`), with the same kinds the built-in agent uses: finished
(`end_turn`), failed (once), waiting for approval (permission), waiting for an
answer (elicitation). Stopped turns notify nobody. A failing notification never
fails the report. See [Notifications](../Notifications.md).

## Agent Picker

The owner-only Run target picker always lists Radium first and every enabled
workspace ACP definition after it, with the shared dark-theme-safe agent icon.
The stable selection is `acp:<agentId>`, independent of the selected Worker;
availability comes from that Worker's `ListAgents` report and current presence.
The Worker list always includes every active identity, never revoked ones.

| Worker                                        | Agent report                    | Agent row       | Worker row with ACP selected |
| --------------------------------------------- | ------------------------------- | --------------- | ---------------------------- |
| None selected                                 | Any                             | Choose a Worker | —                            |
| Offline (heartbeat older than 60 s or absent) | Any                             | Worker offline  | Offline                      |
| Online                                        | Ready                           | No status label | Online                       |
| Online                                        | Needs authentication            | Inline Sign in  | Unavailable                  |
| Online                                        | Failed, unavailable, or missing | Unavailable     | Unavailable                  |

Choosing an agent without a Worker selects the first online Worker reporting
that agent ready, if one exists. Changing Workers never changes the chosen
agent: invalid combinations stay selected, show Unavailable in the summary and
Session context, and disable Send with a short Composer-area notice.
Disabled or deleted definitions restore to Radium once definitions finish
loading. Old persisted `acp:<workerId>:<agentId>` selections migrate to
`acp:<agentId>` and recover their original Worker, preserving Worker tools and
the rest of the draft; malformed ids fall back to Radium.

A New session always starts a **new** agent session: the picker has no
Session row. Existing agent sessions are opened from Home
([Sessions](Sessions.md#agent-session-index)). The directory is derived on the
backend: the selected Project's folder for this Worker, otherwise its reported
temporary directory. There is no directory input.

After the first message, the Session corner keeps `Worker (Agent)` fixed, as
text only; agent icons appear only inside the Run target picker.
