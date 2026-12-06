## 1. Settings contract

- [x] 1.1 Add `recordChatroomContent` (default `false`) to `TelemetrySettings` and `DEFAULT_TELEMETRY_SETTINGS` in contracts; confirm pre-field stored settings parse as off
- [x] 1.2 Accept the field in `telemetry.setSettings` and clear it (with the record-direction flags) when capture is disabled

## 2. Chatroom turn pass-through

- [x] 2.1 In `chats/turn.ts`, pass the workspace record flags to capture when `recordChatroomContent` is on, forced-off values otherwise (all chats)

## 3. Web switch

- [x] 3.1 Add the Chatroom-content switch to the Telemetry panel's Capture group (owner-only settings write, disabled while capture is off, sealed-to-owner-key copy) and plumb it through `SettingsUpdate` and the capture-off write

## 4. Prove unchanged otherwise

- [x] 4.1 Tests: Chatroom turn with the switch on stores owner-openable sealed content; switch off/absent stores fingerprints only; `setSettings` disabling capture clears the switch; legacy settings without the field parse as off
- [x] 4.2 Run contracts/chatroom/observability/server checks for the touched packages, `openspec validate --all --strict`, and browser-verify in the Telemetry panel (chat call appears with openable content when on; member view unchanged)
