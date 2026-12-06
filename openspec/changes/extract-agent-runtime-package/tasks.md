## 1. Extract

- [x] 1.1 Move workers/ and acp/ plus usage/{acp,local,pricing,models}.ts into packages/agent-runtime (activity reads stay for observability)
- [x] 1.2 Replace chatroom imports with the chatroom package's exported access API; replace gateway routable import with a read port (host adapter until gateway package is also consumed directly)
- [x] 1.3 Move e2ee worker-key procedures here; platform keeps shared e2ee policy (lockWorkspace, invalidKeys)

## 2. Wire and prove unchanged

- [x] 2.1 Host mounts workers._/worker._/acp._/usage._ fragments; machine auth re-verification and socket close semantics unchanged
- [x] 2.2 Run workers.test.ts + acp.test.ts (enrollment/replay, sealed Read end-to-end, revocation, frame epoch recovery, zero Postgres writes per frame)
- [ ] 2.3 Real-process check: Worker CLI enrolls/pairs/runs sealed task + ACP session against the composed server (partial, 2026-12-05: server boot + smoke, CLI enrollment and machine-auth refresh verified against the composed process; pairing/sealed-task/ACP legs via the real CLI remain — they need a browser login against migrated data, revisit after the Convex export import)
