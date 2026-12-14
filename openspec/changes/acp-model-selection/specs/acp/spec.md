# ACP spec delta

## ADDED Requirements

### Requirement: A Gateway-profile draft can choose its model before the first prompt

A new Gateway-profile session draft SHALL offer the workspace's Gateway models in the model selector. The chosen model SHALL be applied to the agent before the first prompt runs, including when the agent's live choice values are provider-prefixed forms of the Gateway slug. A native-profile draft SHALL keep using the agent's reported defaults exactly as before.

#### Scenario: Gateway draft lists Gateway models

- **WHEN** the owner opens a new session for an agent's Gateway profile in a workspace with Gateway models
- **THEN** the model selector lists those Gateway models with the first as the starting value, and changing the selector records a draft choice

#### Scenario: Draft choice is applied before the first turn

- **WHEN** a Gateway draft with a chosen model sends its first prompt
- **THEN** the agent receives that model selection before the prompt, even when its live choice value is the provider-prefixed form of the chosen slug, and the first turn runs on the chosen model

#### Scenario: Native draft unchanged

- **WHEN** the owner opens a new session for an agent's native profile
- **THEN** the model selector lists the agent's reported native models and draft choices apply by exact value as before

### Requirement: Each turn retains its own model attribution

Chatroom SHALL label each assistant message with the model explicitly reported for its turn, falling back to the model selected at dispatch. The details SHALL distinguish a selection from a reported model. Changing the session model afterwards MUST NOT change earlier messages' labels. A turn with no recorded model SHALL show no model label.

#### Scenario: An agent reports a different model

- **WHEN** the turn starts with model A selected and the agent explicitly identifies model B for that turn
- **THEN** the completed turn identifies B as reported and a later session update cannot overwrite it

#### Scenario: Model change does not relabel earlier messages

- **WHEN** a session runs one turn on model A, the owner switches the session to model B, and another turn runs
- **THEN** the first turn's messages still label model A and the second turn's messages label model B

#### Scenario: Provider display prefix is not shown in model names

- **WHEN** the agent's choice display name carries its routing provider first (e.g. `Radium Gateway / Model A` for choice `radium/model-a`)
- **THEN** the model selector and the per-turn label show only the model part (`Model A`), never the provider segment

#### Scenario: Replayed history without a recorded model shows no label

- **WHEN** a session's history is replayed after a Worker restart without a reported or recorded model
- **THEN** those messages show no model label, while subsequent live turns retain their own attribution

### Requirement: Reasoning choices follow the active model

Native and Gateway sessions SHALL preserve the agent's reasoning choice labels, order and exact values for the active model. Chatroom MUST NOT invent levels or offer unconfirmed choices from another profile or model. It SHALL hide the control when no applicable choices exist.

#### Scenario: A model exposes custom reasoning values

- **WHEN** an agent offers `Minimal`, `XHigh` and `Max` with values `minimal`, `xhigh` and `custom/max` in that order
- **THEN** the selector displays those labels in order and selecting `Max` sends `custom/max` unchanged

#### Scenario: A model switch replaces the choices

- **WHEN** a switch from A to B replaces A's choices with B's choices and a late response for A arrives
- **THEN** only B's choices and confirmed value remain visible, and an absent reasoning option hides the control

#### Scenario: First prompt depends on two explicit selections

- **WHEN** a draft requests a model and reasoning level
- **THEN** the agent confirms the model first, the level is checked against the refreshed choices and the prompt runs only after both selections are confirmed

#### Scenario: Requested reasoning is unavailable

- **WHEN** the agent rejects, removes or substitutes an explicitly requested level before dispatch
- **THEN** the dependent prompt stays unsent, its text remains available and Chatroom explains the mismatch so the user can choose again

#### Scenario: An older agent offers no reasoning control

- **WHEN** the agent offers no reasoning choices and the user requests no level
- **THEN** the prompt runs with the agent default without a reasoning configuration request

### Requirement: Chatroom preserves measured ACP turn details

Chatroom SHALL show available reasoning selection, elapsed interaction time, time to first assistant text (TTFT), input and output token counts and tokens per second (TPS) for each completed assistant turn. It SHALL distinguish Worker observations from upstream measurements and MUST NOT infer missing values from other turns or session totals.

#### Scenario: A streamed turn has comparable measurements

- **WHEN** the Worker dispatches a prompt, sees a thought at 100 ms and first assistant text at 400 ms, and the turn completes at 3 seconds with 20 input tokens and 60 output tokens over 2 seconds of reported generation
- **THEN** details show Worker TTFT of 400 ms, elapsed time of 3 seconds, 20 input tokens, 60 output tokens and reported-generation throughput of 30 tokens per second

#### Scenario: A tool loop has no matching generation duration

- **WHEN** a turn includes permission waits and several assistant segments but reports only aggregate output tokens
- **THEN** elapsed time includes the waits, the output count appears once and no model TPS is inferred from the interaction duration

#### Scenario: Partial or missing measurements

- **WHEN** a turn has no assistant text, no turn usage or no positive matching generation interval
- **THEN** the corresponding TTFT, token counts or TPS are unavailable rather than fabricated, and independent valid measurements remain visible

#### Scenario: History survives reconnect and configuration changes

- **WHEN** the user changes model and reasoning level, reconnects and loads an earlier retained turn
- **THEN** its original selection and measurements appear once for that turn, and older messages without recorded details do not inherit them

#### Scenario: An interrupted turn precedes a new prompt

- **WHEN** a turn fails or is cancelled before completion and another prompt starts
- **THEN** the interrupted turn is not presented as a completed generation and its timing and counters do not carry into the next turn
