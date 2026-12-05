## 1. Maps

- [x] 1.1 Write `packages/server/src/<domain>/README.md` for every domain folder (auth, workspaces, e2ee, gateway, limits, subscriptions, chats, tools, workers, acp, usage, telemetry, notifications, files, jobs, live, platform pieces)
- [x] 1.2 Each map: purpose in ≤3 lines, entry files (router/service/policy), allowed upstream imports, spec link under openspec/specs/, primary test file, and explicit 'start here, not there' guidance
- [x] 1.3 Add a routing table to AGENTS.md: task keywords → first folder/files to open

## 2. Boundary lint

- [x] 2.1 Add oxlint `no-restricted-imports`-style rules (or extend tooling/oxlint/code-quality.mjs with tests) encoding the DAG: workspaces/platform lowest; gateway above secrets/workspaces; chatroom above gateway; workers/acp above chatroom; telemetry/notifications sinks
- [x] 2.2 Fix or explicitly allowlist existing violations (documented in the change when each is removed by its extraction change)
- [x] 2.3 Add a code-quality test proving a forbidden cross-import is flagged

## 3. Measure

- [x] 3.1 Run three representative tasks (provider limit fix, ACP frame resume bug, chat title bug) with a fresh agent limited to maps+specs; record files opened and time-to-first-edit
- [x] 3.2 Record results in this change; if circles persist at specific seams, feed them into the extract-* designs
