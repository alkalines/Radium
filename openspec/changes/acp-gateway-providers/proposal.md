# ACP Gateway provider redirect

## Why

An ACP agent can only use the Radium Gateway today through a hand-written environment template, and only OpenCode has a verified one — because the Gateway previously spoke only Chat Completions. With the Messages and Responses surfaces in place (change `gateway-multi-protocol-apis`), agents that advertise ACP's configurable-provider capability (probed: Codex ACP advertises `openai` and calls `POST <base>/responses`; Claude Agent ACP advertises `anthropic` and calls `POST <base>/v1/messages`) can be redirected to the Gateway over the ACP connection itself, with no secret in the agent's environment.

## What Changes

- Extend redirect discovery to Gemini Interactions only after verifying an advertised ACP protocol against the Gateway's existing model listing and stateless Interactions surface. Endpoint availability alone does not establish agent compatibility.
- The Worker records, per reported agent, whether it advertises `agentCapabilities.providers` and which protocol types (`apiType` values such as `openai`/`anthropic`) each provider id supports, alongside the existing report fields.
- A definition whose Worker reports a providers-capable agent with a supported protocol offers the Gateway profile even without Gateway env rows; the picker shows `<Name> · Gateway` for it under the existing Gateway-access rules.
- On a Gateway-profile spawn, the Worker calls `providers/list`, then `providers/set` for the matching provider with the Gateway base URL of that protocol and `Authorization: Bearer <Worker Gateway key>` headers, and `providers/disable` for other non-required providers — all after `initialize` and before the first `session/new`/`session/load`. The key travels only over the ACP stdio connection, never in the agent's environment or launch arguments. This also applies to sandbox-backend sessions (env-template sandbox sessions keep today's credential-binding gate). Definitions with Gateway env rows keep the env-template profile; redirect applies only without env rows.
- The Gateway gains unified alias routes under `/api/v1` (`chat/completions`, `responses`, `messages`, `models`) served by the existing handlers, so both apiTypes redirect onto one namespace; the existing namespaced routes are unchanged.
- Agents without the providers capability keep today's env-template Gateway profile byte-for-byte; protocol negotiation stays at the current version and no agent is required to upgrade.
- If `providers/list`/`set` fails or no supported protocol matches, the spawn fails with a fixed explicit reason; the Worker never silently falls back to the agent's native (subscription) provider.

## Capabilities

### New Capabilities

- None.

### Modified Capabilities

- `acp`: new requirement for offering and establishing a Gateway profile by provider redirect, including the key-handling and no-silent-fallback guarantees.
- `gateway`: unified aliases and compatibility checks for redirected model discovery and generation.

## Impact

- `packages/contracts`: ACP report schema gains the providers capability report; the Gateway-profile-offered predicate gains the redirect form.
- `packages/agent-runtime`: `worker_agents` gains a column for the reported providers capability (schema fragment + migration via `db:generate`); the definition/catalogue surfacing passes it to the picker.
- `packages/worker`: the ACP host performs list/set/disable during Gateway-profile spawn (never during availability probing); sandbox probing unchanged.
- `packages/gateway` / `packages/server`: unified `/api/v1` alias routes over the existing handlers only (no second router); the Worker's Gateway key machinery (mint/reconcile/revoke) is reused as-is. The Worker also upgrades `@agentclientprotocol/sdk` to the latest 2.x while keeping the protocol-v1 connection.
- `apps/web`: the agent picker gains redirect-form Gateway entries through the existing `components/session/agents.ts` derivation.

## Out of scope

- Guessing protocol support from agent names, adding stateful Gemini sessions or rewriting agent-specific configuration. Per-turn metrics and reasoning controls belong to `acp-model-selection`.
- Migrating the ACP connection to protocol version 2 wholesale; the redirect is used opportunistically on the current connection only when an agent advertises the capability.
- Routing OAuth/subscription credentials through the Gateway for any agent (unchanged invariant), and revisiting provider-terms exclusions for specific subscription plans.
- Persisting provider configuration across agent processes: configuration is process-scoped, matching one Gateway-profile process per (Worker, agent) as today.
