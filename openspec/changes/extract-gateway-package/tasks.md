## 1. Extract

- [ ] 1.1 Move gateway/, limits/, subscriptions/ into packages/gateway; split each router into service + adapter where policy/persistence are tangled
- [ ] 1.2 Define the deps object explicitly: `{ store (drizzle adapter), kv, secrets, workspaceAccess, capture?, notify? }`; remove direct telemetry/notifications imports behind the capture/notify ports
- [ ] 1.3 Export schema fragments; host aggregates for migrations (FK gaps to workers/chats resolved as in the monolith)

## 2. Wire and prove unchanged

- [ ] 2.1 Host mounts gateway tRPC fragment + OpenAI/subscription Hono routes from the package; namespaces and routes identical
- [ ] 2.2 Run gateway/limits/subscriptions tests (owner/member/stranger matrix, failover, revoked keys, tombstone routability)
- [ ] 2.3 Re-run benchmarks (planRouting, pick/report, recordCompletion) and record numbers in the PR
