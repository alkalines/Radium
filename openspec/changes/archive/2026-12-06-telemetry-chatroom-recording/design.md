# Design

## Context

Chatroom turns narrow the workspace telemetry settings before capture: `packages/chatroom/src/chats/turn.ts` passes `recordInputs: false, recordOutputs: false` unconditionally, because chat content is E2EE to the chat key. Gateway API traffic instead uses the workspace flags as-is and seals content to the owner key. Capture itself (sink, capsule sealer, ingest) already handles Chatroom-sourced requests; only the capture settings the turn hands over suppress recording. Telemetry reads and content/metadata exports already apply the chat-visibility predicate (`visibleIn`) in SQL, independently of how a request was captured. Workspace telemetry settings are stored as one JSONB value parsed against the contracts schema, and the owner-only setSettings procedure clears the record-direction flags whenever capture is disabled.

## Goals / Non-Goals

**Goals:**

- An owner-visible, owner-controlled switch that makes Chatroom turns use the workspace record-inputs/record-outputs flags, defaulting off so existing workspaces keep today's fingerprints-only behavior without any migration.
- No change to capture, sealing, ingest, reads or export machinery — only to which flags a Chatroom turn passes and to the settings contract/UI surface.

**Non-Goals:**

- Per-chat, per-member or per-audience scoping of the switch (considered and rejected below).
- Recording title generation or changing ACP/Worker Gateway capture, which already follows the workspace flags.

## Decisions

- **One new settings field, defaulting off at parse time.** `recordChatroomContent` is added to `TelemetrySettings` with a zod default of `false`, so stored settings written before this change (and imported settings) parse as off; `DEFAULT_TELEMETRY_SETTINGS` carries `false` explicitly.
- **The turn passes the flags through only when the switch is on.** In `turn.ts`, when capture is enabled the turn sends `recordInputs`/`recordOutputs` from the workspace settings if `recordChatroomContent` is set, and forced-off values otherwise — for every chat. The alternative, recording only chats the owner can read (own chats, workspace chats, shared chats the owner is in, derived from the already-computed chat audience), was offered and explicitly rejected by the product owner in favor of all-turns simplicity; the read/export visibility filter remains the enforcement point for who can actually open a sealed request.
- **Disabling capture clears the switch.** `setSettings` already forces the record-direction flags off when `enabled` is false so re-enabling never silently resumes recording; `recordChatroomContent` is cleared the same way. Enabling capture does not turn the switch on by itself — it is a separate, persisted opt-in the owner must set.
- **UI as a switch row in the existing Capture group.** The Telemetry panel gains an owner-only switch under the record-content row, disabled while capture is off, labelled as including Chatroom content, with copy stating the content is sealed to the owner key. It rides the existing `SettingsUpdate` write path (`...settings` spread), so no new procedure is needed.

## Risks / Trade-offs

- **At-rest exposure is the accepted trade-off:** with the switch on, sealed copies of every chat's model-visible content exist under the workspace owner key, including members' personal chats. Reads and both export modes stay visibility-filtered, so the owner still cannot open a member's personal chat through Telemetry — but the ciphertext is present in the database and would be exposed by an owner-key compromise. This is the documented cost of the all-turns scope the owner chose over owner-readable-only scoping; the default-off posture keeps it opt-in per workspace.
- **Legacy settings must not suddenly record:** the zod default plus treating an absent field as off guards stored and imported JSON; a regression test pins the pre-field shape parsing to off.
- **Tool metadata follows content:** when recording is on, tool names and message roles become openable with the content (they are sealed together); when off they stay hidden behind fingerprints, as today — no separate handling needed.
