## 1. Extract

- [ ] 1.1 Move telemetry/, notifications/, usage/{activity,router}.ts (activity parts) into packages/observability
- [ ] 1.2 Refactor TelemetryCapture to accept a sink port; server adapter = current ingest transaction incl. lock, retries, export enqueue
- [ ] 1.3 Replace direct imports from gateway/chatroom/limits/acp with the notify/capture ports those packages already consume

## 2. Wire and prove unchanged

- [ ] 2.1 Host mounts telemetry._/notifications._/usage.* fragments
- [ ] 2.2 Run telemetry capture/decompose/reads/retention, notifications, usage activity tests (owner-only visibility, privacy-mode export, push claim-once)
- [ ] 2.3 Browser-verify: gateway call appears in Telemetry with sealed content openable by owner key; member sees nothing
