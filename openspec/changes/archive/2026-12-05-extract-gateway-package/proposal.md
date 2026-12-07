# Extract the gateway package

## Why

Gateway (providers, credentials, catalogue, API keys, routing, limits,
subscriptions, OpenAI-compatible routes, completion pipeline) becomes
`packages/gateway`, folded with `limits/` and `subscriptions/` — they are
edited together with gateway in practice. This is the most self-contained
domain and the best second extraction after platform.

## What Changes

- `packages/gateway` exports: service factory `createGateway(deps)`, tRPC fragments (`gateway.*`), Hono OpenAI/subscription routes, Drizzle schema fragments (`gw_*` tables keep current names; rename only if free)
- Deps: platform (secrets, workspace access, kv, jobs), contracts/gateway+limits+routing; telemetry capture becomes an injected sink port; limit-event notification becomes an injected notify port
- Limits and subscriptions fold in as gateway submodules (no separate packages)
- Usage recording for completions stays; activity reads move to observability in its own change

## Out of Scope

No routing-policy or wire-format changes (skip_specs); no standalone-gateway deployment in this change (package first, process later if ever).
