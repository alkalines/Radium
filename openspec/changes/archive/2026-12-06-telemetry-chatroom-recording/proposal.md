# Record Chatroom content in Telemetry (opt-in switch)

## Why

Chatroom turns are currently captured with content recording forced off, so a workspace owner who enables telemetry recording still sees only fingerprints for chat traffic and cannot audit or debug what their own chats sent to a model. A self-hosted workspace should be able to opt in explicitly, with the default staying off.

## What Changes

- Add a workspace telemetry setting `recordChatroomContent` (default off, owner-only) with a matching switch in the Telemetry settings panel.
- When the switch is on, a Chatroom turn passes the workspace `recordInputs`/`recordOutputs` flags through to capture instead of forcing them off, for all chats; content is sealed to the owner key exactly like Gateway API traffic, and the existing owner-only, visibility-filtered reads and exports are unchanged.
- When the switch is off (the default, including workspaces whose stored settings predate the field), Chatroom turns keep today's fingerprints-only behavior.
- Disabling capture clears the switch together with the record-direction flags, so re-enabling capture never silently resumes Chatroom content recording.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `telemetry`: Chatroom-turn content recording becomes an owner opt-in instead of unconditionally forced off; the sealed-or-absent guarantee and the privacy-filtered reads are unchanged.

## Out of Scope

- No change to ACP/Worker Gateway calls (they already follow the workspace record flags on the Gateway path), title generation (still uncaptured), or read/export visibility filtering.
- No per-chat or per-member scoping of the switch: it is one workspace setting, and the at-rest trade-off (sealed copies of all chats' content under the owner key) is accepted by the explicit opt-in — see `design.md`.
