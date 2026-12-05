# Extract the chatroom package

## Why

Chats, messages, visibility, turn generation, resumable streams, titles,
tools/MCP/Code Mode, chat keys, and chat attachments become
`packages/chatroom`. This is the most coupled domain (gateway completion,
workers tools, ACP deletion, notifications, telemetry GC), so it comes after
platform and gateway when their ports exist.

## What Changes

- `packages/chatroom` exports: chats/tools tRPC fragments, `POST /api/chat` + stream/resume routes, Drizzle schema fragments (chats, messages, tools, e2ee chat keys/capsules)
- Ports in: `CompletionPort` (gateway internal model), `ChatToolsPort` (worker-backend implements), `NotifyPort`, `AcpDeletionPort` replaced by outbox `chat.deleted` handled in agent-runtime
- Chat key authority moves here from chats/keys.ts; the flat `e2ee.*` namespace is preserved by host assembly of e2ee fragments
- Files: chat-files + sweep move here; generic blob store stays platform

## Out of Scope

No visibility/stream semantics changes (skip_specs); ACP and worker-backend extractions are separate changes that consume these ports.
