## 1. Extract

- [x] 1.1 Move telemetry/, notifications/, usage/{activity,router}.ts (activity parts) into packages/observability
- [x] 1.2 Refactor TelemetryCapture to accept a sink port; server adapter = current ingest transaction incl. lock, retries, export enqueue
- [x] 1.3 Replace direct imports from gateway/chatroom/limits/acp with the notify/capture ports those packages already consume

## 2. Wire and prove unchanged

- [x] 2.1 Host mounts telemetry._/notifications._/usage.* fragments
- [x] 2.2 Run telemetry capture/decompose/reads/retention, notifications, usage activity tests (owner-only visibility, privacy-mode export, push claim-once)
- [ ] 2.3 Browser-verify: gateway call appears in Telemetry with sealed content openable by owner key; member sees nothing (partial, 2026-12-05: capture.test.ts + reads.test.ts cover exactly this against the composed server and real Postgres — sealed content opens with the owner key, other members see nothing; the browser leg via the real UI remains — it needs a browser login against migrated data, revisit after the Convex export import)
