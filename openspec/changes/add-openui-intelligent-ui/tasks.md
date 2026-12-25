# Tasks

## 1. Chatroom and web

- [x] 1.1 Replace the rendering tool and waiting interactions with opt-in inline instructions, validated assistant text, progressive web rendering and explicit follow-up actions. Preserve Gateway completion.

## 2. Verification

- [x] 2.1 Update regression tests, run focused checks, web tests and build, and validate OpenSpec. Record any unavailable integration checks.

The local upstream integration test in `packages/server/src/chats/turn.test.ts` still needs a run with confirmed development Postgres and Valkey services. Live provider output remains unverified.

## 3. Official component library

- [x] 3.1 Integrate the official library with scoped styling, safe actions, matching server guidance and history compatibility.
- [x] 3.2 Verify the station card, rich compositions, unsafe input and schema alignment. Run web and package checks and validate OpenSpec.

An isolated Chromium check rendered the station card, tabbed table and form. Clicking the checklist button passed the expected text to the send callback. The standalone web TypeScript check reports errors outside the OpenUI files.

## 4. Render mode

- [x] 4.1 Contracts and platform: add the response format values and workspace setting, add nullable `response_format` columns to `workspace_settings` and `chats`, and add a migration that removes the retired `openui` tool set id from stored selections.
- [x] 4.2 Chatroom: return and accept the chat override in `chats.get` and `chats.create`, add `chats.setResponseFormat` for chat managers, resolve the effective format per turn, and remove OpenUI from tool sets and tool runtime.
- [x] 4.3 Web: add the Composer + menu item, the differs-from-default chip, the draft snapshot field and the Chat defaults switch. Remove OpenUI from the Tools dialog and Tools settings.
- [x] 4.4 Guidance: rewrite the model instructions and examples, and generate them once per process.
- [x] 4.5 Verify: update affected tests, add default and override coverage, run package typechecks, lint, focused tests and `openspec validate --all --strict`. Record service-dependent tests that could not run.

## 5. Intelligent UI library

- [x] 5.1 Add the pinned library, wrap `Image` and `HtmlView`, render version 3 replies with its theme, and keep versions 1 and 2. Verified by the web spec, example and render tests.
- [x] 5.2 Generate `openui-intelligent-spec.json`, validate version 3 programs (functions, `Action`, `@OpenUrl`, `@Each` loop variables, no `Query`/`Mutation`/`@Run`) and build the prompt from the library rules. Verified by the chatroom OpenUI tests.
- [x] 5.3 Add the image proxy route with address classification, redirect re-checks, type sniffing, limits, rate limit and in-flight cap. Verified by the gateway media, image proxy and server route tests.
- [x] 5.4 Add the workspace HTML view switch (contract, column, migration, Chat defaults row) and the turn metadata. Verified by the workspace settings and turn tests.
- [x] 5.5 Route program links and `@OpenUrl` through the shared confirmation dialog, also used by Markdown, and send form values visibly. Verified in a browser on a standalone render.

No signed-in end-to-end browser run was done. The dev app requires an account, and the standalone render did not use the app's Tailwind styles.

## 6. Repair and steady streaming

- [x] 6.1 Reject on the server every program the client would not render: generate `openui-intelligent-schema.json` and check argument types. Verified by the chatroom repair tests and the web schema test.
- [x] 6.2 Repair broken programs before the reply ends: watcher, two attempts, time limit, message metadata, corrected programs in later turns, and the Rich UI repair model setting (contract, column, migration, `gateway.models.setOpenUiRepairModel`, Chat defaults row). Verified by the chatroom repair tests and the server turn, settings and catalogue tests.
- [x] 6.3 Keep live programs mounted, show finished statements only, hide a half-typed fence and show the repair note. Verified by the web OpenUI tests and a headless Chromium run of `SessionThread`: before, a streamed program collapsed 9 to 17 times and moved the scroll position by up to 584 px; after, it never shrank, remounted or scrolled back.
- [x] 6.4 Put the repair note on its own line below the preview, end it when its repair settles, and report each outcome without waiting for the assistant's next output. Verified by the chatroom repair tests, the web OpenUI tests and a headless Chromium run of `SessionThread`.
- [x] 6.5 Show a placeholder conversation until a chat's history can be shown, open history together with its programs, and hold the place of a live program that has nothing to show yet. Verified by the web OpenUI tests and a headless Chromium run of the Session screen with simulated chat data.
- [x] 6.6 Accept capitalized data keys, which the validator took for components, and stop storing the server's verdict so affected replies recover. Verified by the chatroom and web OpenUI tests and by rendering the reported program in headless Chromium.

The repair model's answers were simulated in tests. A repair by a live provider and the settings row in a signed-in browser remain unverified.
