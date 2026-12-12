# Tasks

## 1. Report and catalogue plumbing

- [ ] 1.1 Add the optional providers report (`providerId`, `supported`, `required`) to the ACP contract schemas in `packages/contracts/src/acp/contract.ts` and extend `acpGatewayProfileOffered` (or its successor predicate) with the redirect form; verify with `bun run --cwd packages/contracts typecheck` and contract unit tests for both offer forms
- [ ] 1.2 Store the report on `worker_agents` via the agent-runtime schema fragment and `bun run --cwd packages/server db:generate`, surfacing it through the agent report/catalogue procedures; verify with the server ACP suite (`bun run --cwd packages/server test src/acp`) plus a migration smoke against `radium_test` when services are up

## 2. Worker host redirect

- [ ] 2.1 Capture `agentCapabilities.providers` from the initialize response in `AcpAgentProcess` and include it in `agentReport`; verify with `bun run --cwd packages/worker test:unit` host tests against the test agent
- [ ] 2.2 Implement list/set/disable in the Gateway-profile spawn path of `host.ts` (fixed apiType→base URL map, key only in headers, no set during probing, explicit failure reasons, no native fallback); verify with host tests using a fake providers-capable agent asserting call order (initialize → list → set → disable → session/new), header absence from the child environment, and the failure scenarios in the spec
- [ ] 2.3 Replay the probed Codex (`openai`) and Claude Agent (`anthropic`) request sequences against a Gateway test server (models list then responses/messages with the set headers) in the Worker or server suite; verify the recorded upstream path and auth match the probe findings

## 3. Picker and verification

- [ ] 3.1 Derive redirect Gateway entries in `apps/web/src/components/session/agents.ts` under the existing Gateway-access/sandbox availability rules; verify with `bun run --cwd apps/web test` (`agents.test.ts` cases for redirect entries, hidden when access is off, sandbox combo labelling)
- [ ] 3.2 Run `bun run --cwd packages/worker typecheck`, `bun run --cwd packages/server typecheck`, `bun run lint packages/worker packages/agent-runtime packages/contracts packages/server apps/web`, `bun run format:check` on touched paths, `openspec validate acp-gateway-providers --strict`, and update the ACP README maps (`packages/agent-runtime/src/acp/README.md`, `packages/worker` ACP notes) for the provider-redirect Gateway profile; verify all pass
