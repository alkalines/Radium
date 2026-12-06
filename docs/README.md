# Documentation

Behavior lives in [`openspec/specs/`](../openspec/specs/) — one spec per capability, including `interface-design` for the web UI — and planned behavior changes start as [`openspec/changes/`](../openspec/changes/) entries; do not add behavior content here, propose it as an OpenSpec change instead.

Current operational guides:

- [Deployment and local development](deployment.md) — the Compose quickstart, environment, schema changes, and the one-off import of an existing Convex deployment.
- [Architecture](architecture.md) — how the shipped system maps onto the repository: web app, server composition host, domain packages, Postgres/Valkey, and the per-machine Worker.
- [API](api.md) — the OpenAI-compatible Gateway endpoints on the deployment origin, plus a note on the internal tRPC/WebSocket surfaces.
- [Interface design](Interface_Design.md) — stub redirecting to the `interface-design` spec.

Everything under [`deprecated/`](deprecated/README.md) is preserved history (research, the pre-rewrite report, and guides for systems that have been replaced); entry guides there now stub to the current pages above. Link to history as history, never as current behavior.
