# Design

## Context

See proposal.md. Current state: the Worker host negotiates `protocolVersion` 1 (`packages/worker/src/acp/process.ts`), reports agent capabilities into `worker_agents` (`packages/agent-runtime/src/acp/agents.ts`), and establishes Gateway profiles only by expanding env templates (`packages/contracts/src/acp/gateway.ts`, `expandGatewayEnv`). `docs/deprecated/ACP/Agents.md` already probed this path (2026-11-05): Codex ACP advertises `providers` with `openai` (then `GET <base>/models`, `POST <base>/responses`); Claude Agent ACP advertises `anthropic` (then `GET <base>/v1/models`, `POST <base>/v1/messages`). The providers methods live in the ACP v1 and v2 draft schemas as unstable (current ACP docs, Dec 2026); the Worker upgrades `@agentclientprotocol/sdk` to the latest 2.x for this change while keeping the v1 connection, so older agents keep working unchanged. Re-probed live 2026-12-14 against a logging mock: `@agentclientprotocol/codex-acp` 2.14.1 (list → one non-required `openai` provider; with base `<origin>/api/v1` it calls `GET /api/v1/models` then streaming `POST /api/v1/responses`, forwarding the full headers map) and `@agentclientprotocol/claude-agent-acp` 0.117.1 (list → one non-required `main` provider supporting `anthropic`/`bedrock`/`vertex` with current base `https://api.anthropic.com` — no `/v1`, it appends `/v1/...` itself; with base `<origin>/api` it calls `GET /api/v1/models?limit=1000` with `Authorization`, `x-api-key` and `anthropic-version`). Claude's agent also rejects model lists with no Claude-compatible model, so a redirect to a workspace without Claude models fails explicitly at `session/new` — acceptable, and never a silent native fallback.

## Goals / Non-Goals

**Goals:**

- Redirect providers-capable agents to the correct Gateway surface with the key only in ACP headers.
- Keep env-template profiles, probing, sandbox rules, and signature verification byte-identical for everyone else.

**Non-Goals:**

- Protocol-version-2 migration of the host connection, or any change to frame streaming, commands, or interactions.

## Decisions

- **Capability recorded at report time.** The agent report gains `providers?: {providerId, supported[], required}[]` (empty/absent = unsupported), stored on `worker_agents` as one nullable jsonb column via the agent-runtime schema fragment + `db:generate`. The picker derives the redirect Gateway entry from definition-enabled + report-supported-apiType, mirroring how sandbox availability is already derived. Alternative rejected: probing `providers/list` live from the server (the server never speaks to the agent process; the Worker is the only ACP client).
- **Redirect happens inside the existing spawn critical section.** In `host.ts`, after `process.ready` (initialize answered, capabilities in hand) and before the spawn promise resolves to a session, the host calls list/set/disable through the SDK's unstable provider methods, with a raw JSON-RPC fallback over the same connection if the pinned SDK lacks a typed method. Probing reuses the ephemeral-process path and stops after initialize/list — never set. Alternative rejected: setting providers lazily at first prompt (sessions must exist before prompts; the RFD requires configuration before `session/new`).
- **apiType → Gateway base URL is a fixed map on the Worker, over a unified `/api/v1` namespace.** The Gateway gains alias routes `POST /api/v1/chat/completions`, `POST /api/v1/responses`, `POST /api/v1/messages` and `GET /api/v1/models` served by the existing handlers (namespaced `/api/openai/v1/*` and `/api/anthropic/v1/*` routes unchanged). Both probed agents call `…/models` on the unified path but expect different list shapes, so `GET /api/v1/models` answers the Anthropic shape when an `anthropic-version` header is present (Anthropic clients always send it; OpenAI clients never do) and the OpenAI shape otherwise. The Worker sets `openai` → origin + `/api/v1` (agent appends `/responses`, `/models`) and `anthropic` → origin + `/api` (agent appends `/v1/messages`, `/v1/models`, landing on the unified namespace; a literal `/api/v1` base would double the `/v1` — live-probe evidence). Unknown apiTypes are ignored, so future Gateway surfaces can be added without a contract change. The Worker's `gateway.url` option becomes the Gateway origin; the env-template `{{gateway.url}}` value stays origin + `/api/openai/v1` byte-for-byte. Redirect headers: `Authorization: Bearer <key>` for both, plus `x-api-key: <key>` for `anthropic` (both probed agents forward the full map; the Anthropic surface accepts either).
- **No protocol bump.** Agents that only speak protocol 1 keep working; the providers methods are called only when `agentCapabilities.providers` is present in the initialize response, per the RFD's own negotiation rule. This keeps the change inside the Worker + report schema and out of the frame/session machinery.
- **Sandbox redirect allowed; env-form gate unchanged.** Env-template Gateway sandbox sessions still require the definition's declared credential binding (existing requirement). A redirect-form Gateway sandbox session instead receives `providers/set` over the in-sandbox stdio ACP connection — the key is never in the sandbox environment or launch arguments — and the Gateway hostname is added to the sandbox network allowlist like the binding host is today. The picker offers the Gateway+sandbox combo for redirect entries following sandbox availability, and keeps the binding label for env entries. A required provider with no Gateway-served protocol fails the spawn explicitly (it cannot be disabled, so no redirect can guarantee the agent makes no native calls).

## Risks / Trade-offs

- [Unstable SDK surface changes shape between releases] → Isolate the three calls behind one Worker-local helper typed against the wire schema (not SDK internals); pin behavior with the existing test-agent fixtures plus a fake providers-capable agent.
- [An agent accepts `providers/set` but ignores it for already-loaded sessions] → Configuration is applied to a freshly spawned Gateway-profile process before any session exists, which is the process-per-profile invariant the host already maintains; a session created later in that process inherits it.
- [Claude Agent forwards headers differently than probed (Authorization handling)] → Verification task requires a live-shape test double replaying the probed request sequence (models list, then messages) against the Gateway test server before this is called done; credential forwarding surprises fail the test, not production silently. (Re-probe 2026-12-14: both current agents forward the full headers map, `Authorization` and `x-api-key` alike.)
- [An agent's model catalogue rejects Gateway model slugs (Claude requires Claude-compatible models)] → Surface as the agent's explicit `session/new` failure; never fall back to native. Documented per-agent in the Worker README.

## Migration Plan

Additive: new nullable report column (no backfill; existing rows read as no-capability until the Worker's next report). Rollback = revert host + contract; stored reports with the new field are ignored by older code. Depends on `gateway-multi-protocol-apis` having landed the Responses/Messages surfaces.

## Open Questions

- None blocking. How each agent sends its session id for Activity joins (Codex probe saw none) remains a per-agent verification item inside the tasks, not a spec change: Gateway calls without a session id stay attributed to the Worker's key, as today.
