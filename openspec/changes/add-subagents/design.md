# Design

## Shape: a subagent is a chat with a detached runner

```
parent turn (streamText, tools incl. CodeMode/radium_bash)
   |  tools.radium.subagents.spawn({role, task, model?})
   v
spawn service (chatroom) --creates--> child chat row (parent link, role, model,
   |                                   provisional E2EE epoch, copied selections)
   |--returns immediately {subagentId, chatId}
   v
detached runner registry (server in-process)
   drain IRC inbox -> build child instructions (role + AGENTS/skills)
   -> streamText over Gateway completion port (child capture context)
   -> child tools: Worker (role-filtered) + web_search + skills + CodeMode*
   -> seal reply into child chat (lease, finishTurn-shaped)
   *CodeMode inventory excludes subagents namespace and question interaction
```

The child turn cannot reuse the HTTP entry point as-is: `handleChatTurn` expects a client body carrying sealed history revisions and the exact recipient key, and it seals client-sent messages. The implementation extracts the shared core (authorise, build prompt/tools, lease, `streamText`, `onGeneration` accounting, seal-and-finish) into an internal runner used by both the HTTP turn and the subagent runner, with the subagent path supplying a server-constructed first user message (the spawn task) and the child chat's current public key as recipient. The extraction must keep every existing turn test green; if extraction proves too invasive, the fallback is a parallel runner duplicating the seam list in `turn.ts` — recorded as the first apply spike, not a silent fork.

## Spawn, wait, and lifetime

Spawn creates the child chat and a `subagent_runs` row, registers an `AbortController` in the in-process runner registry, starts the turn without awaiting it, and returns ids. `wait` awaits a per-run completion promise (resolved by the runner's finish/abort paths) with the caller's timeout and AI SDK `abortSignal`; CodeMode's 10-minute envelope and interaction TTLs bound a single blocking wait, and timed-out waits return snapshots. Cancelling aborts the controller; the finish path seals partial output exactly like Stop. The concurrent-active cap is an owner-configurable workspace setting (`subagentConcurrency`, default 8, positive-integer validated, written only by owners beside the model-pool procedures); the spawn service enforces the configured value with a fixed error result beyond it, so raising the limit needs no deploy and lowering it never kills running subagents (it only blocks new spawns). On server restart, runs still marked running are reaped to `interrupted` by the same crashed-run discipline as chat leases; nothing auto-resumes. Background Worker Bash stays per-call foreground sealed tasks inside the child turn (30 s bound); "waiting for terminal execution" in this change means `wait` on the subagent, which internally waits on its calls — a true background-PTY Worker capability is explicitly a follow-up, not smuggled in.

Status (`queued|running|awaiting-approval|completed|failed|cancelled|interrupted`) lives on `subagent_runs` with CAS transitions; awaiting-approval is derived/cached from the interaction store so the tray and `list` agree. Live updates ride platform live invalidations (parent chat invalidated on spawn/status/IRC events); no new channel.

## Child inventories and approvals

Explore: `worker_read` + skill discovery/load + `web_search` (when keyed) + CodeMode over exactly those. General: the parent's selected Worker tools (+sandbox target copied) + the same plus CodeMode, minus `question`, minus subagent surfaces. Both exclude session tools that prompt the user (`question`), which is also why CodeMode inside a child cannot raise question interactions; approval interactions for writes remain and resolve in the child chat's interaction store, so approving requires entering the subagent (or a future tray approve affordance signing the same payload — the store already carries the exact input JSON).

Explore reads use the parent standing grant with the new `subagentParentChatId` scope: the grant statement (owner-signed, workspace-row serialized) optionally names one parent chat; sealed read requests for descendants carry `parentChatId` inside the signed-envelope AAD area and the Worker checks worker+directory+tools+parentage against the statement. Trust note recorded honestly: the Worker cannot independently verify parentage beyond the sealed request, but a server able to forge it already relays reads under the parent grant, so this adds no new server capability — the same argument the existing sealed dispatch already relies on.

## IRC coordination store

New table `subagent_messages(id, workspace_id, parent_chat_id, from_chat_id, to_chat_id NULL=broadcast, kind, sealed_text, created_at)` plus a delivery table `subagent_message_deliveries(message_id, chat_id, read_at NULL)` — one row per recipient (main = parent chat id; broadcast fans out at send time to main + then-active subagents, plus a late-joiner rule: subagents spawned later do not retroactively receive broadcasts). `sealed_text` is sealed per recipient chat public key at send time (titles-sealing precedent), so each chat's panel decrypts only its own copies and at-rest storage never holds plaintext; routing metadata (ids, kind, timestamps) is server-visible like other chat metadata. Delivery: both the HTTP turn and the subagent runner gain a `prepareStep` hook that drains unread deliveries for the acting chat and appends them as `IRC [<from role/kind>] <text>` system-context messages for that step, CAS-marking `read_at` only for the drained set. Delivery at turn start is the step-0 drain. `question-request` is a kind, not a tool path: the child system prompt (role section, not only the skill) states the rule, and the skill elaborates the pattern (batch questions, propose defaults, main relays via `question`, answer returns over IRC). The user-facing panel is read-only; the user addresses agents by entering chats.

## Model pool and scoring

Storage: `subagent_model_pool(workspace_id, slug, intelligence NUMERIC NULL, coding NUMERIC NULL, cost_economy NUMERIC NULL, updated_at, updated_by)` — row presence is pool membership; scores nullable = unrated (scoring treats unrated intelligence/coding as 5 and shows "unrated"). Owner writes reuse the gateway models-router validation pattern (routable now + catalogue type `chat`). Cost-economy auto value is computed at selection time, not stored: from the pool's catalogue price-per-token (dispatch quote inputs already in gateway), cheapest = 10, priciest = 0, linear between, all-equal = 5; an explicit stored cost_economy overrides. Selection weights: explore `{intelligence .5, coding .1, cost .4}`, general `{intelligence .35, coding .45, cost .2}`; deterministic tie-break lower price, then slug. Explicit spawn `model` arg is honoured only if in-pool (ignored-with-note otherwise) — this makes the pool the user's cost guardrail even against prompt injection from tool results. Empty pool inherits the parent turn model (which the spawn result reports). Settings UI lives with gateway Models settings (owner), reusing the model list; per-model sliders/steppers at 0.5 steps.

## Provisional E2EE epoch

Server-side spawn cannot produce a creator binding signature (no browser identity), and reusing the parent key is impossible (binding/AAD are per-chat). Design: the spawn service generates a fresh keypair with the platform sealing primitives, inserts epoch 1 marked `provisional` with wraps = custody only (creator identity; plus workspace member key iff parent scope is workspace), and seals child content to that public key from message one — satisfying "encrypted from creation". The first client open unwraps custody (same unwrap path as importer custody sidecars, which already solved server-sealed-then-client-adopted keys for imports), then runs the ordinary bind+rotate client flow to epoch 2 over the real audience; concurrent first-opens serialise on the workspace row and re-check bound state, exactly as rekey does. Worker receipt verification accepts a provisional recipient only when the sealed task's chat is flagged provisional _and_ carries the parent chat id, for read-class tasks under `subagentParentChatId` grants; write receipts to provisional chats wait for binding (general subagents spawned from an unbound parent surface a fixed "open the subagent once to enable writes" tool error instead of weakening verification). Spike first: confirm against `packages/worker/src/tasks.ts` authorise/verify and `keys.ts` validation which of these checks actually gate provisional recipients; if a check cannot distinguish provisional safely, reads also wait for binding and background explore degrades to computing until first open — the spec's observable contract then needs the recorded amendment before apply proceeds.

## Usage accounting

Child generations settle via the normal pipeline with `chat` = child chat (capture context cloned from the parent turn, narrowed identically), so `chat_completions` rows, cost estimates, and telemetry capture behave exactly like titles. Parent `chatCost` gains descendant sums via `parent_chat_id` (agent-runtime usage), returning `{own, subagents:[{chatId, role, model, cost, steps, unknown, pending}], total}`; Activity needs no change (child rows carry the copied `project_id`) beyond verifying the privacy filter walks parent linkage (telemetry spec scenario). Child `onGeneration` is kept separate from the parent message metadata — subagent cost must not inflate the parent message's own execution stats.

## Alternatives rejected

A server-side nested `generateText` that is not a chat (ephemeral subagent) was rejected: it cannot be entered, resumed, sealed, or cost-broken-down like a session, which the request explicitly requires. Browser-mediated spawn (pause the parent tool until a Tab mints keys) was rejected as the primary path because it couples background work to an open unlocked client; it remains the fallback if the provisional-epoch spike fails. Running agent CLIs through `worker_bash` was rejected: 30 s foreground cap, no Gateway routing/usage/capture, and bypasses every approval/identity seam. Direct subagent tools in the main list were rejected by requirement: CodeMode namespace + virtual commands only, taught by skill.

## Preservation and verification

With no subagents spawned, parent turns are unchanged (new `prepareStep` drain is a no-op without deliveries; tool inventories gain only the radium namespace functions inside CodeMode). Tests: spawn/wait/cancel lifecycle with a fake completion port, inventory exclusion tables per role, IRC delivery/read-once semantics, model-selection table (weights, ties, auto cost, overrides, empty pool), provisional bind concurrency, grant-descendant read accept/refuse at the Worker, cost rollup vs Activity totals, and Home-list exclusion. Integration verification needs real Postgres/Valkey and a real paired Worker for the sealed paths; unit fakes alone are not claimed as integration proof.
