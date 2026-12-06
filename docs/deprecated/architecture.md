# Architecture (moved)

This pre-cutover guide described the Convex backend as the current system and is no longer maintained. The current, shipped architecture — one server process (`packages/server`) behind the web app's single origin, Postgres as system of record, Valkey for ephemeral/live state, per-machine Workers — is described in [`docs/architecture.md`](../architecture.md), with behavior in [`openspec/specs/`](../../openspec/specs/). The original text is preserved in git history before the `cutover-remove-convex` change.
