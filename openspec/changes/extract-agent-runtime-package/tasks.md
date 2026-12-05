## 1. Extract

- [ ] 1.1 Move workers/ and acp/ plus usage/{acp,local,pricing,models}.ts into packages/agent-runtime (activity reads stay for observability)
- [ ] 1.2 Replace chatroom imports with the chatroom package's exported access API; replace gateway routable import with a read port (host adapter until gateway package is also consumed directly)
- [ ] 1.3 Move e2ee worker-key procedures here; platform keeps shared e2ee policy (lockWorkspace, invalidKeys)

## 2. Wire and prove unchanged

- [ ] 2.1 Host mounts workers._/worker._/acp._/usage._ fragments; machine auth re-verification and socket close semantics unchanged
- [ ] 2.2 Run workers.test.ts + acp.test.ts (enrollment/replay, sealed Read end-to-end, revocation, frame epoch recovery, zero Postgres writes per frame)
- [ ] 2.3 Real-process check: Worker CLI enrolls/pairs/runs sealed task + ACP session against the composed server
