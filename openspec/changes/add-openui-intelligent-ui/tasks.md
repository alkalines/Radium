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
