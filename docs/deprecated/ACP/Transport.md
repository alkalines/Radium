# ACP Transport Through Convex (superseded)

This guide described the Convex ACP frame relay and is superseded: ACP frames, resume and interactions now run over the server's live layer (`packages/agent-runtime/src/acp/stream.ts` on platform `live/log.ts`), with the Worker speaking stdio ACP to the agent locally and relaying normalized events to the server. See the [ACP spec](../../../openspec/specs/acp/spec.md) and the [live-layer spec](../../../openspec/specs/live-layer/spec.md). The original text is preserved in git history before the `cutover-remove-convex` change.
