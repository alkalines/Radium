## 1. Contracts and server socket rotation (`packages/contracts`, `packages/agent-runtime`, `packages/platform`)

- [x] 1.1 Add the `refresh` payload kind (`{ kind: "refresh" }`, strict) to `localAiCommandPayloadSchema` and `"refresh"` to `LOCAL_AI_COMMAND_KINDS` in `packages/contracts/src/local-ai/contract.ts`
- [x] 1.2 Add `send(data: string)` to the `OpenSocket` lifecycle interface in `packages/platform/src/trpc/ws-bridge.ts` (already implemented by `PeerSocket`) and widen the server keep-alive pong wait from 5 s to 20 s
- [x] 1.3 In `packages/agent-runtime/src/workers/sockets.ts`, send the tRPC reconnect request on each registered Worker socket 60 s before its token expires (best-effort), keep the `4401` close at expiry as fallback, and clear both timers on socket close
- [x] 1.4 Add `'refresh'` to the `local_ai_commands_kind_check` constraint in the schema fragment and generate the migration (`bun run --cwd packages/server db:generate`), reviewing the generated diff
- [x] 1.5 Tests: socket rotation requests reconnect ahead of expiry and still closes `4401` at expiry when rotation does not happen; revocation close unchanged

## 2. Worker client hardening (`packages/worker`)

- [x] 2.1 Raise the token cache refresh skew from 30 s to 120 s in `src/auth/token.ts`, documented against the server's 60 s rotation lead
- [x] 2.2 In `src/control.ts`: set the socket client `retryDelayMs` (0, then doubling capped at 10 s) and `pongTimeoutMs` 20 s; make transient identity-check failures keep the last verified identity and connected status while refused/mismatched checks still disconnect at once; back off downlink resubscription 5 s → 30 s with jitter, reset on data
- [x] 2.3 Tests in `src/control.test.ts`: a transient recheck failure after verification keeps connected and a later success keeps it; a refused recheck still reports disconnected; token exchange at rotation time returns a fresh token (skew)

## 3. Local AI refresh command (`packages/worker/src/local-ai`, `packages/local-ai`)

- [x] 3.1 Worker host: map the `refresh` kind (worker-serialized, no engine action; the terminal post-command report is the fresh scan), keeping signature verification and receipt semantics identical to `resolve`/`preflight`
- [x] 3.2 Host tests: a signed refresh receipts `done` and delivers a fresh report after the claim; a forged refresh receipts its fixed refusal with no scan; a refresh claimed after reconnect works from the `sync` read
- [x] 3.3 Standalone CLI: add a `status` command printing the manager snapshot as bounded JSON, with a CLI test

## 4. Web surface (`apps/web`)

- [x] 4.1 Add `"refresh"` to the no-engine-hint kinds in `local-ai-panel.tsx` and a Refresh header action that queues the signed refresh for each online Worker through the existing `queueCommand` path, disabled while queued/pending or with no online Worker
- [x] 4.2 Verify the panel still typechecks via the web build and the existing web suites

## 5. Documentation and verification

- [x] 5.1 Update `packages/worker/README.md` connection paragraph (rotation without disconnect, transient-check tolerance, standalone `start` vs the `--watch` dev pane) and the local-ai README command list
- [x] 5.2 Run focused suites: Worker unit (`control`, token, local-ai host), `packages/local-ai` tests, server workers/Local AI suites against the dev services, root `typecheck` for touched packages, targeted lint/format, web build/test
- [x] 5.3 Run `openspec validate --all --strict`; report integration verification honestly (unit/fake-boundary vs live dev-server rotation observation, and anything blocked on the user-run Docker services)
