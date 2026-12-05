## 1. Extract

- [ ] 1.1 Move chats/, tools/, files/{chat-files,sweep}.ts and chat-key parts of e2ee into packages/chatroom
- [ ] 1.2 Replace direct imports: gateway internal-model → CompletionPort; workers chat-tools/selection/downlink → ChatToolsPort + selection port; notifications/session → NotifyPort; telemetry/gc enqueue → jobs outbox event
- [ ] 1.3 Replace acp imports (findAcpSession, queueAcpDeletion, binding checks) with a small `AcpChatPort` read interface + `chat.deleted` outbox handler owned by agent-runtime; host wires the adapter until agent-runtime extracts

## 2. Wire and prove unchanged

- [ ] 2.1 Host mounts chats._/tools._ fragments and chat HTTP routes; `chats.get` agent/activeStream fields preserved via the ACP port
- [ ] 2.2 Run chats/tools/files tests: visibility matrix, two-Tab resume, stop saves interrupted, 204-after-save, reaper, member-removal rekey
- [ ] 2.3 Browser-verify the Session screen (two Tabs, reload resume) against the composed server
