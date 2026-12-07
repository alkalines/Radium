# Design

## Context

workers/router.ts today mounts acp's machine router and usage machine
procedures — that composition is the seam proving these belong together.

## Decisions

- **One package, two subdomains** (`workers/` identity+tasks, `acp/`
  sessions+frames) with an internal interface; no split unless a second
  consumer for the worker backend alone appears.
- **Chatroom is a lower layer**: agent-runtime imports its access API
  package-to-package; chatroom must not import agent-runtime (the
  `chat.deleted` outbox handler is registered by the host to agent-runtime's
  handler, keeping the DAG acyclic).

## Risks

- `worker.*` machine-auth surface is security-critical: extraction must not
  change procedure middleware or token verification; workers.test.ts matrix
  is the gate.
