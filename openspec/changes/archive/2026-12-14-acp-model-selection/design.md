# Design

## Context

The original OpenCode 2.5.1 Gateway probe found an empty draft selector and historical labels tied to current session state. It also observed provider-prefixed model values (`radium/<slug>`) and a full configuration response after model selection. That probe does not establish which reasoning choices or usage fields another agent or model supplies.

## Goals / Non-Goals

**Goals:**

- Gateway drafts can pick a Gateway model before the first prompt, and that pick is what the first turn runs on.
- Preserve each turn's attribution and measurements independently of later session changes.
- Support model-dependent reasoning through negotiated ACP configuration without assuming a fixed vocabulary.

**Non-Goals:**

- Changing pin/preference semantics or the server's cost and usage accounting.
- Recovering models for turns replayed from agent history after a Worker restart (the agent transcript carries none); those turns simply show no label.

## Decisions

- **Refresh dependent configuration.** The original draft synthesis below supplies the model selector. Exclude inherited `thought_level` choices unless confirmed for the same profile and model. Apply the model first and consume the returned config and subsequent `config_option_update` events. Replace dependent choices rather than merging them. Bind pending edits to the model and ignore superseded responses. Use exact option ids and opaque values for reasoning; restrict `acpConfigValueFor` suffix and key matching to model options.
- **Gate the dependent prompt.** Serialize model and effort selection before dispatch. Check the agent's acknowledged values against the explicit request; an omitted effort accepts the agent default. On rejection, mismatch or stale selection, stop the dependent prompt, keep its text available and show the current choices. Verify the command queue enforces this even when draft commands were submitted together. Never automatically resend a prompt.
- **Observe one prompt at a time.** Use a monotonic Worker clock from ACP prompt dispatch to the terminal response, including tool and permission waits. Record the first nonempty assistant text at receipt, excluding thoughts, tools, replay and status updates. Normalize turn usage before emitting the final timeline update. Prefer explicit, unambiguous turn model information over the starting selection; distinguish selected from reported values. Do not infer facts from session totals, current config, provider names or nearby Gateway requests.
- **Keep rate and duration comparable.** Use valid turn output tokens divided by positive matching generation seconds. Prefer explicit matching generation duration. For a single uninterrupted text response with matching counts, label the first-to-last text interval rate as Worker-observed. Omit that fallback for tool loops, mixed token scopes or zero intervals. Never label total interaction time as model generation time.
- **Carry optional facts through retained items.** Extend the contracts timeline and existing Worker update path with a bounded turn summary associated with the final assistant item, preserving per-item model stamps. Render the summary once per turn. Use the existing authorized frame, snapshot and history paths, with no new telemetry read, table, job or topic. Old frames remain valid. A transcript reconstructed solely from the agent cannot recover missing facts.
- **Synthetic Gateway draft config from reported defaults.** Reuse the reported model option id with the workspace's Gateway models (`gateway.models.available`) and select the first by default. Omit unconfirmed reasoning choices. Send draft choices as `set_config` commands before the first prompt. Without a reported model option or Gateway models, keep the empty fallback rather than guessing an id or spawning a second agent per draft.
- **Host-side value translation for Gateway profiles.** Drafted values are Gateway slugs; live Gateway choices are agent values (`radium/<slug>`). In `set_config` execution for a Gateway-profile session, when the requested value is not a live choice, the Worker maps it to the choice whose value ends with `/<slug>` or whose `modelKey` matches, via a shared contracts helper (`acpConfigValueFor`). Native profiles keep exact-value application byte-for-byte. Alternative rejected: teaching the web draft the `radium/` prefix convention (agent-specific, unknown before `session/new`).
- **Item-level model stamp, not a patch op.** `AcpItem` gains optional `model` (the existing `AcpTurnModel`); the Worker timeline stamps the turn-start model (captured in `prompt()`) onto items created during the turn. Item stamps survive snapshots, history pages and epoch rollover because they ride the items themselves, and the web fold already preserves unknown item fields generically. A `session.patch` turn-model op was rejected: patches apply to current session state, so retrofitting it onto earlier items in the fold would need turn-scoped patch semantics solely for this label.
- **Label formatting reuses the picker vocabulary.** The web derives each message's label from its stamped model with the same `modelDisplayName`/`inferModelAuthor` mapping the selector uses; messages without a stamped model render no label (previously every message showed the current model).

## Risks / Trade-offs

- [The same binary exposes different choices across profiles or models] → Treat only the latest applicable live choices as authoritative. A rejected explicit selection blocks its dependent prompt.
- [Snapshot/history frames grow by one small object per turn item] → Bounded by the existing per-item caps; the model object is three short strings.
