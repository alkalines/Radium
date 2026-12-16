# Tasks

Sections 1–4 record the original model selection work. Sections 5–8 extend it and require fresh verification.

## 1. Contracts

- [x] 1.1 Add optional `model` (`AcpTurnModel`) to timeline item bases in `packages/contracts/src/acp/contract.ts` and a shared `acpConfigValueFor(config, configId, value)` translation helper (exact → `/<value>` suffix → `modelKey` match) in `packages/contracts/src/acp/models.ts`; verify with `bun run --cwd packages/contracts typecheck` and contract unit tests for the translation forms

## 2. Worker

- [x] 2.1 Stamp the turn-start model onto timeline items: `setTurnModel` on `AcpTimeline` applied in `base()`, set from `prompt()`'s captured model and cleared at turn end; verify with timeline unit tests (stamped turn items carry the model, next turn restamps, replayed updates carry none)
- [x] 2.2 Translate drafted Gateway slugs in `set_config` execution for Gateway-profile sessions via the contracts helper (native exact-value path unchanged), and add configurable model choices to the scripted test agent; verify with a host test (Gateway session, drafted slug `small` reaches the agent as its prefixed choice value; native session sends values verbatim)

## 3. Web

- [x] 3.1 Build the Gateway draft config from reported defaults + Gateway models in `config-controls.tsx` (`acpGatewayDraftConfig`) and use it for Gateway drafts in `session-screen.tsx`; stop falling back to native defaults in the live Gateway session screen before its first config arrives; verify with web tests for the synthesis (choices replaced, id/structure preserved, undefined without defaults or models)
- [x] 3.2 Label each assistant message with its own turn's stamped model: expose per-message labels from the view model, thread them through `SessionThread` as an override of the single label, and remove the current-session global label from the ACP screen; verify with view-model tests (two turns keep distinct labels after a later change; unstamped turns have none)

- [x] 3.3 Strip the provider display prefix (`<Provider> / <Model>`) from agent model names in the selector and per-turn labels via a shared contracts helper; verify with contracts and web unit tests

## 4. Verification

- [x] 4.1 Run worker unit tests, `bun run --cwd apps/web test`, `bun run --cwd apps/web vite:build`, typechecks for contracts/worker/server, `bun run lint` and `bun run format:check` on touched paths, and `openspec validate acp-model-selection --strict`; verify all pass

## 5. Contracts and configuration

- [ ] 5.1 Restrict Gateway choice translation to model options. Test arbitrary reasoning values, including slashes and values resembling model keys, without rewriting them.
- [ ] 5.2 Add bounded optional turn details and provenance to timeline contracts. Test old frames, missing fields, invalid counts and nonpositive timing intervals.
- [ ] 5.3 Worker and agent-runtime: apply model changes before effort, reconcile returned and pushed config and prevent dependent prompt dispatch on mismatch. Test grouped draft commands, stale responses, rejected changes, omitted effort and agents without reasoning support.

## 6. Worker turn measurements

- [ ] 6.1 Extend the scripted agent and timeline tests with deterministic timing, explicit and missing usage, model overrides, thoughts before text, tool waits, cancellation and consecutive prompts. Finalize the turn summary before publishing terminal updates.
- [ ] 6.2 Verify TPS for matched generation duration and uninterrupted observed text, and omit invalid rates for mixed scopes, zero intervals and tool loops. Keep existing usage settlement independent.

## 7. Chatroom

- [ ] 7.1 Refresh the reasoning selector from applicable model configuration in native and Gateway sessions. Test exact labels, ordering, unknown values, hidden controls and recovery with the unsent prompt preserved.
- [ ] 7.2 Render per-turn details and measurement sources alongside the existing model label. Test multiple assistant segments, retained history, later configuration changes, partial data and legacy frames.

## 8. Verification

- [ ] 8.1 Exercise Worker command ordering, reconnect, snapshot and history delivery through the server ACP suite with real dev services and `radium_test`. Verify private chat access and no duplicate usage settlement.
- [ ] 8.2 Run focused contracts and Worker tests, web tests and build, affected typechecks, scoped lint and formatting and `openspec validate --all --strict`. Report live native and Gateway agent checks separately from scripted coverage.
