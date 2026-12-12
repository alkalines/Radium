# Design

## Context

See proposal.md. Current state: the Worker host negotiates `protocolVersion` 1 (`packages/worker/src/acp/process.ts`), reports agent capabilities into `worker_agents` (`packages/agent-runtime/src/acp/agents.ts`), and establishes Gateway profiles only by expanding env templates (`packages/contracts/src/acp/gateway.ts`, `expandGatewayEnv`). `docs/deprecated/ACP/Agents.md` already probed this path (2026-11-05): Codex ACP 2.5.0 advertises `providers` with `openai` (then `GET <base>/models`, `POST <base>/responses`); Claude Agent ACP 0.101.0 advertises `anthropic` (then `GET <base>/v1/models`, `POST <base>/v1/messages`). The providers methods live in the ACP v2 draft schema as unstable; `@agentclientprotocol/sdk` 2.2.0 (the Worker's version) ships their types in its unstable entry point.

## Goals / Non-Goals

**Goals:**

- Redirect providers-capable agents to the correct Gateway surface with the key only in ACP headers.
- Keep env-template profiles, probing, sandbox rules, and signature verification byte-identical for everyone else.

**Non-Goals:**

- Protocol-version-2 migration of the host connection, or any change to frame streaming, commands, or interactions.

## Decisions

- **Capability recorded at report time.** The agent report gains `providers?: {providerId, supported[], required}[]` (empty/absent = unsupported), stored on `worker_agents` as one nullable jsonb column via the agent-runtime schema fragment + `db:generate`. The picker derives the redirect Gateway entry from definition-enabled + report-supported-apiType, mirroring how sandbox availability is already derived. Alternative rejected: probing `providers/list` live from the server (the server never speaks to the agent process; the Worker is the only ACP client).
- **Redirect happens inside the existing spawn critical section.** In `host.ts`, after `process.ready` (initialize answered, capabilities in hand) and before the spawn promise resolves to a session, the host calls list/set/disable through the SDK's unstable provider methods, with a raw JSON-RPC fallback over the same connection if the pinned SDK lacks a typed method. Probing reuses the ephemeral-process path and stops after initialize/list — never set. Alternative rejected: setting providers lazily at first prompt (sessions must exist before prompts; the RFD requires configuration before `session/new`).
- **apiType → Gateway base URL is a fixed map on the Worker.** `openai` → `<gateway.url>/responses`-family base (the Worker's configured Gateway origin + `/api/openai/v1`), `anthropic` → origin + `/api/anthropic/v1`. Unknown apiTypes are ignored, so future Gateway surfaces can be added without a contract change. The Worker's existing `gateway.url` option already points at the Gateway origin.
- **No protocol bump.** Agents that only speak protocol 1 keep working; the providers methods are called only when `agentCapabilities.providers` is present in the initialize response, per the RFD's own negotiation rule. This keeps the change inside the Worker + report schema and out of the frame/session machinery.
- **Sandbox interaction unchanged.** A sandboxed Gateway session still requires the definition's declared credential binding/network allowlist (existing requirement); the redirect headers travel over the in-sandbox stdio ACP connection exactly like env templates travel today, and neither path places the key in the sandbox environment.

## Risks / Trade-offs

- [Unstable SDK surface changes shape between releases] → Isolate the three calls behind one Worker-local helper typed against the wire schema (not SDK internals); pin behavior with the existing test-agent fixtures plus a fake providers-capable agent.
- [An agent accepts `providers/set` but ignores it for already-loaded sessions] → Configuration is applied to a freshly spawned Gateway-profile process before any session exists, which is the process-per-profile invariant the host already maintains; a session created later in that process inherits it.
- [Claude Agent forwards headers differently than probed (Authorization handling)] → Verification task requires a live-shape test double replaying the probed request sequence (models list, then messages) against the Gateway test server before this is called done; credential forwarding surprises fail the test, not production silently.

## Migration Plan

Additive: new nullable report column (no backfill; existing rows read as no-capability until the Worker's next report). Rollback = revert host + contract; stored reports with the new field are ignored by older code. Depends on `gateway-multi-protocol-apis` having landed the Responses/Messages surfaces.

## Open Questions

- None blocking. How each agent sends its session id for Activity joins (Codex probe saw none) remains a per-agent verification item inside the tasks, not a spec change: Gateway calls without a session id stay attributed to the Worker's key, as today.
