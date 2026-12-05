# Design

## Context

Chatroom sits in the middle of the DAG: above platform/gateway, below
workers/acp/observability. The cycles to break are documented in
package-boundary-maps results; this change implements the port choices.

## Decisions

- **Outbox over direct calls for lifecycle reactions** (chat deleted →
  ACP close/delete; member removed → rekey/GC): reactions are jobs, so
  chatroom never imports acp/telemetry internals.
- **Synchronous ports only where the caller needs the answer in-band**:
  completion creation, tool execution, notify best-effort (savepoint
  semantics preserved through the port).
- **Generation lease + resumable stream stay package-internal**, using
  platform kv/bus ports and the live-layer chat-streams helper.

## Risks

- `chats.router` imports acp policy for binding/selection checks: the port
  must cover binding derivation exactly, or ACP chats regress silently —
  covered by acp.test.ts cases kept green.
