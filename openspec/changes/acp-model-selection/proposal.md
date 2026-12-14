# ACP model selection, reasoning controls and turn metrics

## Why

Two model-selection defects reported in live testing of an OpenCode Gateway session:

1. In a new Gateway-profile draft the model selector showed only the generic fallback and could not be changed: Gateway drafts deliberately get no reported defaults, but nothing replaced them with the Gateway models, so the picker was empty. The user could only discover the model after the first prompt created the session.
2. Every message's model label is derived from the session's _current_ model, so changing the model mid-session retroactively relabels earlier messages. The Worker already records each turn's starting model for usage; the timeline UI just never stamps it per turn.

## What Changes

- Use the selected model's live ACP reasoning choices for native and Gateway sessions. Refresh them after a model change and confirm explicit selections before prompting. Draft defaults may describe a different model.
- Show each assistant turn's model, reasoning selection, elapsed time, time to first text, token counts and throughput where supported. Preserve the source of measurements so agent latency is distinguishable from upstream inference time.
- A Gateway-profile draft lists the workspace's Gateway models in the model selector (built from the agent's reported model-option structure with Gateway choices), and the chosen model is applied to the agent before the first prompt, exactly like native draft choices. When the live Gateway session's choice values are provider-prefixed (e.g. `radium/<slug>`), the Worker translates the drafted slug to the agent's choice value for Gateway-profile sessions.
- Label assistant messages with the model explicitly reported for their turn when available, otherwise the selection captured at dispatch. Leave unknown history unlabeled. Changing the session model afterwards never relabels earlier messages.

## Capabilities

### New Capabilities

- None.

### Modified Capabilities

- `acp`: Gateway draft selection, model-dependent reasoning controls and turn attribution and metrics in the session timeline.

## Impact

- `packages/contracts` and `packages/worker`: optional timeline facts, model-only slug translation, confirmed configuration and Worker timing.
- `packages/agent-runtime`: verify command ordering and preservation of optional facts across frame delivery and retained history.
- `apps/web`: model-aware draft and live controls, per-message labels and turn details.

## Out of scope

Vendor-specific effort tables, parsing private agent logs, changing cost settlement, reconstructing missing history and requiring a protocol upgrade.
