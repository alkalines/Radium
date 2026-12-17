# Proposal

## Why

Plain Markdown answers cannot show data: a model asked for a comparison, a chart, or a small form today can only emit a table or a Mermaid block, even when an interactive surface would answer better. OpenUI (thesysdev/openui) lets the model author a restricted declarative language that the client interprets into host-registered components, so Radium can offer generative UI in normal chat without ever executing model-written HTML or JavaScript on the server or in the page.

## What Changes

- Add an opt-in built-in tool set `openui` (default off, per workspace defaults with per-chat override) exposing one tool, `render_ui`, that the model calls in the normal chat turn when a structured or interactive surface serves the answer better than prose.
- The model authors an OpenUI Lang program as the tool's `code` input in the same turn and the same main LLM request; no separate converter LLM call is introduced, so no new per-task model setting is needed and Gateway accounting is unchanged from a normal tool call.
- The server validates the program with the OpenUI Lang parser before accepting the call (bounded size, known components and functions only, allowlisted actions only), returns parse errors to the model as the tool result so it can self-correct within the turn's step cap, and never executes, fetches, or stores anything server-side for a program.
- The web client renders accepted programs inline in the assistant message (streaming progressively while the tool input arrives) using a small Radium-owned component library built on `@openuidev/react-lang`: display components such as Card, Text, Table, BarChart/LineChart, List, and Badge, plus local-state form components (Form, Button, TextInput, Select) whose only effects are built-in OpenUI actions (`@ToAssistant`, `@Set`, `@Reset`) handled by the host, except that a form rendered with `wait: true` holds the tool call open and returns the submitted values to the model as the tool result in the same turn (the T3 Code A2UI pattern), falling back to `@ToAssistant` next-message delivery when not waiting.
- Explicitly exclude the unsafe OpenUI surfaces: no `HtmlArtifact` iframe component, no dashboards JavaScript interpreter, no `Query`/`Mutation` data tools, and no `@OpenUrl`; unknown components, functions, and actions are dropped or rejected rather than executed.
- Persist the program as the tool part of the sealed assistant message, so history, fork, and revert round-trip it exactly like other content, and re-render from the stored program on load.
- If a future variant adds a separate generation call for models that cannot use tools, it must follow the title-generation precedent exactly: workspace model setting validated against routable catalogue type, Gateway capture and cost attribution under the chat context, and no plaintext storage.

## Out of Scope

- Converting whole prose replies into UI after the fact (a separate post-processing LLM call), whole-response OpenUI Lang instead of Markdown, and any data-fetching tools inside a program.
- The OpenUI Gateway hosted service, prompt correction/fallback services, the `@openuidev/react-ui` prebuilt chat surface, and the dashboards QuickJS interpreter; Radium self-hosts prompt generation and rendering locally.
- Non-React surfaces (ACP sessions, native apps) rendering programs: unsupported clients show the program's components only where the web renderer exists and otherwise fall back to a labelled code block.

## Capabilities

### New Capabilities

- None. OpenUI is a chat rendering and tool capability owned by the existing chatroom and interface-design capabilities.

### Modified Capabilities

- `chatroom`: a new selectable `openui` tool set, a validated `render_ui` tool authored in the same turn, the OpenUI library prompt appended to the system prompt only when the set is enabled, and programs persisted as sealed tool parts.
- `interface-design`: the inline rendering contract for generative UI — Radium component vocabulary on semantic tokens, flat surfaces, motion and width rules, and graceful fallback when a program cannot render.

## Impact

- Owning packages: `packages/contracts` (tool-set registry entry and `render_ui` input schema), `packages/chatroom` (tool assembly in `tools/runtime.ts`, library prompt generation from a shared component spec, server-side Lang validation), `apps/web` (Renderer integration, component library, message-part rendering branch in `components/session/`), and `packages/platform`/`packages/gateway` only if the optional future converter call needs a workspace model setting.
- New direct dependencies: `@openuidev/lang-core` and `@openuidev/react-lang` (MIT), pinned, with install/runtime telemetry disabled for self-hosted builds (see design.md); no required hosted service is introduced.
- Security boundary: model output is data interpreted by the Lang parser and rendered only through host-registered components; nothing model-written is executed as code in the backend or the browser beyond those components' props, which must never use raw-HTML or unsafe-URL passthrough.
