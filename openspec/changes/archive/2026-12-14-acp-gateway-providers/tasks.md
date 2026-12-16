# Tasks

Sections 1–3 cover the original redirect scope. Section 4 tracks the additional protocol work.

## 1. Report and catalogue plumbing

- [x] 1.1 Add the optional providers report (`providerId`, `supported`, `required`) to the ACP contract schemas in `packages/contracts/src/acp/contract.ts`, extend `acpGatewayProfileOffered` (or its successor predicate) with the redirect form, add the fixed apiType→base-URL map (`openai`→origin+`/api/v1`, `anthropic`→origin+`/api`) beside it in `packages/contracts/src/acp/gateway.ts`, and relax definition validation so Gateway enabled with no env rows is valid; verify with `bun run --cwd packages/contracts typecheck` and contract unit tests for both offer forms
- [x] 1.2 Store the report on `worker_agents` via the agent-runtime schema fragment and `bun run --cwd packages/server db:generate`, surfacing it through the agent report/catalogue procedures; verify with the server ACP suite (`bun run --cwd packages/server test src/acp`) plus a migration smoke against `radium_test` when services are up

## 2. Worker host redirect

- [x] 2.1 Capture `agentCapabilities.providers` from the initialize response in `AcpAgentProcess` and include it in `agentReport`; verify with `bun run --cwd packages/worker test:unit` host tests against the test agent
- [x] 2.2 Implement list/set/disable in the Gateway-profile spawn path of `host.ts` and in the sandbox-backend spawn (fixed apiType→base URL map, key only in headers, no set during probing, explicit failure reasons, no native fallback, unredirectable required provider fails); verify with host tests using a fake providers-capable agent asserting call order (initialize → list → set → disable → session/new), header absence from the child environment, and the failure scenarios in the spec
- [x] 2.3 Replay the probed Codex (`openai`) and Claude Agent (`anthropic`) request sequences against a Gateway test server (models list then responses/messages with the set headers) in the Worker or server suite; verify the recorded upstream path and auth match the probe findings
- [x] 2.4 Mount the unified `/api/v1` alias routes (`chat/completions`, `responses`, `messages`, shape-negotiating `models`) in `packages/gateway/src/gateway/http.ts` over the existing handlers, existing namespaced routes untouched; verify with server Gateway HTTP tests (aliases answer in wire format with x-api-key/Bearer, models shape by `anthropic-version`, namespaced routes still serve)

## 3. Picker and verification

- [x] 3.1 Derive redirect Gateway entries in `apps/web/src/components/session/agents.ts` under the existing Gateway-access rules, with the sandbox combo following sandbox availability for redirect entries (binding label kept for env entries), and update the ACP settings form copy for redirect-only Gateway definitions; verify with `bun run --cwd apps/web test` (`agents.test.ts` cases for redirect entries, hidden when access is off, sandbox combo labelling)
- [x] 3.2 Run `bun run --cwd packages/worker typecheck`, `bun run --cwd packages/server typecheck`, `bun run lint packages/worker packages/agent-runtime packages/contracts packages/server apps/web`, `bun run format:check` on touched paths, `openspec validate acp-gateway-providers --strict`, and update the ACP README maps (`packages/agent-runtime/src/acp/README.md`, `packages/worker` ACP notes) for the provider-redirect Gateway profile; verify all pass

## 4. Additional redirect protocols

- [ ] 4.1 Worker: probe an Interactions-capable ACP provider with a disposable key and local recorder. Document the advertised type, URL construction, header names, listing format, streamed output and second-turn history without credentials or prompt content. If incompatible, record the blocker and leave enablement open.
- [ ] 4.2 Contracts, Worker and web: cover unverified protocols, changed live reports, required providers, arbitrary agent names and no native fallback. After 4.1 confirms compatibility, extend the shared mapping and test discovery and launch, including sandbox credential isolation.
- [ ] 4.3 Gateway and server: exercise the verified request sequence against the real HTTP boundary with `radium_test`, checking model visibility, streaming, one settlement per generation, revoked keys and rejection of server-side continuation.
- [ ] 4.4 Repeat affected package tests and typechecks, web build, scoped lint and formatting, and `openspec validate --all --strict`. Report live agent results separately from fixture coverage.
