## 1. Scaffold

- [x] 1.1 Create `packages/platform` (package.json with explicit deps, tsconfig, exports map: ports, live, jobs, secrets, auth, trpc, workspaces, e2ee-policy, testkit)
- [x] 1.2 Move ports/, live/, jobs/, secrets/, rate-limit/, logging/, files/{store,policy}.ts (chat-files stays chatroom), system/ into platform; fix imports to workspace:*
- [x] 1.3 Move trpc/{init,context,procedures}.ts as factories over a Context interface with extension points (identity/worker verifier injected, not imported from workers)
- [x] 1.4 Move workspaces/, projects/, preferences/ and e2ee/{account,directory,workspace-keys,invites,policy}.ts (identity + workspace keys); chat keys and worker keys stay with their domains

## 2. Break cycles

- [x] 2.1 Auth: `createAuth` accepts injected hooks (OPAQUE payload hooks, personal-workspace provisioner) instead of importing e2ee/workspaces internals
- [x] 2.2 Workspaces settings: remove gateway routable import — catalogue validation of default/title model moves to the gateway settings writer (chatroom/gateway change coordinates)
- [x] 2.3 Member removal: replace direct chats/e2ee calls with outbox jobs (`workspace.member-removed`) handled by chatroom/e2ee owners; keep transactional enqueue

## 3. Host wiring

- [x] 3.1 Reduce packages/server to composition: server.ts, http/{app,ws,services}, trpc/router.ts assembly, db/schema/index.ts aggregation, tasks/, env.ts (plus the domains pending their own extraction changes, which stay in the host until then)
- [x] 3.2 Preserve every tRPC namespace and the `server/trpc` AppRouter type export exactly
- [x] 3.3 Run server + contracts typecheck and full server test suite; bun format/lint on touched paths
