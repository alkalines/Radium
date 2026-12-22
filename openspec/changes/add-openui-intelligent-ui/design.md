# Design

## Context

Rich UI is a per-chat render mode, independent of tool selection and model tool support. The assistant writes complete `openui-lang` fences in ordinary text. The raw text travels through the existing resumable stream and sealed message history. No new jobs, ports or topics are needed. Four nullable columns are added (`chats.response_format`, `workspace_settings.response_format`, `workspace_settings.open_ui_html_view`, `workspace_settings.open_ui_repair_model`), along with one HTTP route for the image proxy.

## Decisions

Store the mode as `response_format` (`markdown` or `openui`) on `workspace_settings` and `chats`. A `null` chat value follows the workspace default, and a `null` workspace value means `openui`. Values live in `contracts/chatroom/response-format`. A chat override does not touch `builtin_tool_sets`, so changing the render mode never freezes the chat's tools. The migration removes the retired `openui` id from stored tool selections. Earlier opt-ins become the new default, and other chats move to the new default too. We rejected keeping the tool set id because it couples two unrelated settings. We rejected a per-request setting like reasoning effort because it would not reach other tabs or shared-chat members, and owners could not set a default.

`chats.get` returns the stored override. `chats.create` accepts one for drafts, and `chats.setResponseFormat` changes it for chat managers. Owners set the workspace default through `workspaces.updateSettings`. The Composer's + menu offers a "Rich UI" checkbox. A toolbar chip appears only when a chat differs from the workspace default, and clicking it restores the default. A choice that matches the default is stored as `null`.

Render new replies with the MIT-licensed `@openuidev/intelligent-ui-library` 0.0.6, OpenUI's port of ChatGPT's Intelligent UI. It provides titles, badges, grids, carousels, images, icons, charts, tables, forms, steppers, SVG drawing, math, flashcards and data functions such as `@GroupBy` and `@Format`. It is loaded on demand in Web and pinned exactly, because 0.x releases can change positional signatures. Replies record `openUiVersion: 3`. Version 2 (a curated `@openuidev/react-ui` 0.20.7 subset) and version 1 stay registered, so stored replies keep their schemas. We rejected staying on the react-ui subset because it cannot draw the screenshots' media cards, stepper forms or KPI layouts.

Radium extends the library through `library.extend` and does not fork it:

- **Images:** `Image` rewrites remote URLs to `/api/openui/image?url=…`. The server (`packages/chatroom/src/openui/image-proxy.ts`) fetches over `node:http(s)` with a `lookup` hook. The hook refuses a connection when any resolved address is private, loopback, link-local, metadata, multicast or reserved (`addressRisk` in gateway `media.ts`), which closes DNS-rebinding gaps. It allows up to 3 re-checked redirects, 10 s and 8 MiB. It only passes PNG, JPEG, GIF, WebP and AVIF whose magic bytes match. It sends no cookies, referrer or client address, and responds with `nosniff`, a sandbox CSP and `Cross-Origin-Resource-Policy: same-origin`. The route requires a session and refuses a cross-site `Sec-Fetch-Site`. Limits are 120 images a minute per user and 16 fetches in flight per process. `data:` images stay inline.
- **HtmlView:** gated twice. The turn lists it in the prompt and validator only while `workspace_settings.open_ui_html_view` is on (default off), and records `openUiHtmlView` in metadata. Web renders the view only while the workspace's current setting is on; otherwise a note takes its place. The library runs it in an `allow-scripts` sandbox whose CSP permits script CDNs only.
- **Links:** every anchor inside a program and every `@OpenUrl` action opens the shared `ExternalLinkDialog`. Markdown replies use the same dialog through Streamdown's `linkSafety.renderModal`.
- **YouTube:** kept as is: a `youtube-nocookie.com` iframe without same-origin access to Radium.

`apps/web/scripts/generate-openui.ts` writes `openui-intelligent-spec.json` for Chatroom. It contains the prompt spec without JSON schemas, the positional fields used for validation, the `@` function names (read from lang-core's generated builtin list, which is not exported) and the library's own prompt rules and examples. Chatroom never imports React. After a library upgrade, rerun `bun run --cwd apps/web generate:openui` and review newly exposed sinks. A web test compares the file with the active library.

Generate instructions with `@openuidev/lang-core` 1.3.0, once per process for each HTML view setting. Handwritten guidance comes first: when UI helps, reply shape, data honesty, and Radium specifics (confirmed links, visible form values). The library's own rules and three examples follow. The prompt is about 37 KB, so it sits directly after the invariant orientation and before skills and the Code Mode catalog, keeping both in one cacheable prefix. Runtime prompt telemetry is opt-in upstream, and install telemetry stays disabled. No hosted service is required.

Version 3 validation admits the library's components and functions plus `@ToAssistant`, `@Set`, `@Reset`, `@OpenUrl` and `Action([...])`. `Query`, `Mutation` and `@Run` stay out, so programs never fetch. `@Each` loop variables are not treated as missing statements. Form values and `@ToAssistant` context are appended to the sent message as a visible JSON block of at most 8 KiB, never hidden.

Mark Rich UI replies in message metadata with the library version. Scan top-level fences on the server before sealing and on the client during streaming and replay. Validate each program independently with the expression parser and bounded reference traversal, then with the library's argument types. `openui-intelligent-schema.json`, generated next to the prompt spec, lets the server use the same parser as the client; before, the server accepted programs that the client then showed as source. Only the client evaluates approved expressions. Preserve rejected source for inspection and keep controls inactive during streaming.

Repair programs in the turn, not later (`packages/chatroom/src/tools/openui-repair.ts`). Chats are end-to-end encrypted, so the server has the plaintext only while the reply streams. A watcher on the model stream starts a repair when a broken fence closes and holds only the `finish` part until running repairs settle, so text never waits. Each repair gets two attempts and 60 seconds, and one request repairs at most four programs. Corrections travel in the message metadata as `openUiRepairs`, pairs of the exact source and its replacement, so the assistant text stays as written. We rejected rewriting the text because streamed deltas cannot be taken back, and an offset key because continued replies add text parts. We rejected a client-triggered repair because it needs a second route that accepts plaintext and a write to a sealed message. The repair model gets the library syntax without the guidance and examples, the program and the problems found, but not the conversation. The setting is `workspace_settings.open_ui_repair_model`, written by `gateway.models.setOpenUiRepairModel` like the title model.

Keep a live program mounted. The renderer used to blank the program on every prefix that did not validate and to remount it when the fence closed. It now keeps the last source that rendered and shows only finished statements once `root` is complete, because a call without its last arguments can lay out differently, such as a grid before its column count. We rejected a minimum height during streaming because releasing it at the end causes the same jump.

Remove waiting interactions. Forms bind local state and use explicit actions for follow-ups through the normal send path. Old tool calls remain ordinary history traces. Keep the Gateway adapter reading across filtered frames until it produces output or settles.

## Verification

- Chatroom and web tests cover the generated spec, prompt content and examples, version 1–3 validation, the HTML view switch, image URL rewriting, visible form values, unsupported actions, mixed fences, streaming, replay and escaped text.
- Gateway and chatroom tests cover address classification and proxy refusals: private targets, redirects, SVG, mismatched bytes, oversize and the in-flight cap. A server test covers the route's 401 and 403.
- Server tests cover default and override resolution, chat-manager authorization, the shape of workspace settings and version 3 metadata on streamed turns.
- A browser check of a standalone render confirmed charts, a KPI row, the form, the carousel, proxied image requests, the link confirmation and visible form values.
- A headless browser run of `SessionThread` streamed the library examples and a trip planner token by token and measured the reply's height and scroll position each frame. See task 6.3.

## Risks

- **Prompt cost.** About 9k tokens per Rich UI turn. Mitigation: placing it early keeps it inside the provider's cached prefix.
- **0.x library.** Signatures may change. Mitigation: the exact pin and spec test, plus the version number in each reply.
- **Image proxy load.** Each request may buffer up to 8 MiB. Mitigation: the rate limit and in-flight cap. The IPv6 `::a.b.c.d` form is not decoded. If `HTTP(S)_PROXY` is honoured by the runtime, the address check would see the proxy (unverified).
