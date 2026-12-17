# Tasks

## 1. Contracts and validation

- [ ] 1.1 Register the `openui` built-in tool set (default off) and the `render_ui` input schema in `packages/contracts/src/chatroom/tools.ts`
- [ ] 1.2 Define the component spec (names, descriptions, append-only Zod schemas, examples) shared by prompt generation and validation in `packages/chatroom`
- [ ] 1.3 Implement server-side Lang validation (size cap, root required, component/function allowlists, action allowlist, no Query/Mutation/HtmlArtifact) returning correctable tool errors

## 2. Server integration

- [ ] 2.1 Add `render_ui` to `buildChatTools` under the existing tool-capability gate and CodeMode inventory
- [ ] 2.2 Append the library prompt section (lang-core `generateSystemPrompt`) only when the set is enabled, after the skills/CodeMode sections
- [ ] 2.3 Implement waiting forms server-side: `wait: true` validation (exactly one Form, declared fields), one-shot interaction registration/await under abortSignal, bounded value validation, timeout no-answer result
- [ ] 2.4 Pin `@openuidev/lang-core` (server) with telemetry-disabled install verification in the server build context

## 3. Web rendering

- [ ] 3.1 Build the Radium component library with `@openuidev/react-lang` on semantic tokens (display components first, then Button/TextInput/Select with `@Set` state)
- [ ] 3.2 Render `render_ui` tool parts inline in `session-message.tsx` for streaming and stored states, with `initial={false}` and no size animation on updates
- [ ] 3.3 Wire `@ToAssistant` to send the next user message; ensure no other action reaches the host
- [ ] 3.4 Render waiting forms in the Composer slot (question-prompt precedent) from any Tab, with submit locking and timeout state
- [ ] 3.5 Add the invalid/unsupported fallback (labelled code block) for finished invalid programs and non-web part readers

## 4. Verification

- [ ] 4.1 Unit tests: validation accept/reject table, prompt presence by tool-set state, disabled-set byte-identical prompt snapshot
- [ ] 4.2 Client tests: streaming-prefix rendering, stored-history rendering, invalid-program fallback, markup-in-text-prop escaping, waiting-form submit/timeout/lock
- [ ] 4.3 Spikes recorded in design.md: react-lang peer compatibility, streamed tool-input granularity through Gateway, offline install/build with OpenUI telemetry disabled
- [ ] 4.4 Run web build/tests, affected package typechecks/tests, and `openspec validate --strict`
