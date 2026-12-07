# Worker Identity Component (removed)

This guide described the isolated Convex worker-identity component (`packages/worker-component`), which was deleted at cutover. Worker enrollment, keys and presence are now ordinary server tables and procedures in `packages/agent-runtime/src/workers` (see the [worker-backend spec](../../../openspec/specs/worker-backend/spec.md)); the Worker-side identity and enrollment flow is documented in [`packages/worker/README.md`](../../../packages/worker/README.md). The original text is preserved in git history before the `cutover-remove-convex` change.
