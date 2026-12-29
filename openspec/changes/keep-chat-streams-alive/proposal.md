# Proposal

## Why

A chat reply can go silent while Radium checks a dashboard or waits for a tool. The browser can lose the connection even though the server finishes and saves the reply.

## What Changes

- Keep sending and resumed chat connections active during quiet periods without adding messages or triggering another turn.
- Leave dashboard saving rules, repair deadlines and recovery from unrelated network failures unchanged.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `chatroom`: Keep quiet replies connected through a ten-second idle limit.

## Impact

`packages/chatroom` owns both HTTP responses. `apps/web` consumes them through the existing proxy. `packages/server` hosts the integration tests. No new storage or service is needed.
