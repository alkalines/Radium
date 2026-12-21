# Design

## Context

Use the existing workspace and chat selection to enable OpenUI independently of model tool support. The assistant writes complete `openui-lang` fences in ordinary text. The raw text travels through the existing resumable stream and sealed message history. No new jobs, ports, topics or tables are needed.

## Decisions

Use the MIT-licensed `@openuidev/react-ui` 0.20.7 library in Web, loaded on demand. Select safe components explicitly, use plain text for content that could otherwise load remote Markdown resources, and scope appearance to the Session. Generate a serializable library description for Chatroom so the server never imports React or a client. Version reply metadata to keep earlier positional schemas readable. After a library change, review newly exposed actions and props and run `bun run --cwd apps/web generate:openui`. A web test compares the generated description with the active library.

Generate inline instructions locally with `@openuidev/lang-core` 1.3.0 from the same positional schemas used by `@openuidev/react-lang`. Keep syntax, bindings and streaming guidance. Replace stock navigation, dashboard patch examples and whole-response instructions with registered actions and complete examples. Keep install telemetry disabled and renderer observability off. No hosted service is required.

Mark enabled replies in message metadata. Scan top-level fences on the server before sealing and on the client during streaming and replay. Validate each program independently with the expression parser and bounded reference traversal. Only the client evaluates approved expressions. Preserve rejected source for inspection and keep controls inactive during streaming.

Remove waiting interactions. Forms bind local state and use explicit actions for follow-ups through the normal send path. Old tool calls remain ordinary history traces. Keep the Gateway adapter reading across filtered frames until it produces output or settles.

## Verification

Cover prompt selection, unsupported actions, mixed fences, streaming, replay and escaped text in Chatroom and web tests. Exercise streamed text through the existing local upstream turn suite when development services are available.
