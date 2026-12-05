# Extract the agent-runtime package (workers backend + ACP)

## Why

Server-side Workers (identity, enrollment, tasks, downlink, keys, presence)
and ACP (agents, sessions, commands, interactions, frames, ACP/local usage)
become one `packages/agent-runtime`: they share the downlink, the `worker.*`
machine router, warm-session handling, and are changed by the same tasks.
Last of the domain extractions, on top of chatroom's ports.

## What Changes

- `packages/agent-runtime` exports: workers._/worker._ fragments, acp.* fragment, ACP/lifecycle services, Drizzle schema fragments (workers, acp, usage)
- Depends on: platform (e2ee policy/workspace audience), chatroom access API (`authorizeChat`, insertChat surface), gateway routable-models read port
- `worker.*` composition (acp machine router + local-usage procedures) moves from workers/router into this package's own assembly, mounted by the host
- Downlink topics/notices unchanged (`worker:{id}`, acp-* notices); frame topics unchanged (`acp:{chat}:{epoch}`)

## Out of Scope

No protocol/transport changes (skip_specs); the `packages/worker` host executable is untouched except contract imports if paths change.
