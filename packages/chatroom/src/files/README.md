# files (chatroom)

The chats-facing half of the sealed-blob file store: linking pending uploads into sealed chat messages, inlining stored files into model messages, and sweeping unreferenced pending uploads after 24 hours. The generic blob store, upload/download transport, and per-chat read policy stay outside this package (`platform/files/*` and the server's `files/router.ts`/`routes.ts`).

## Start here

- **Linking/inlining:** `chat-files.ts` (`linkChatFiles`, `inlineStoredFiles`, `storedFileIds` — consumed by chats).
- **Sweep:** `sweep.ts` (`sweepFiles`, task `files:sweep` in `packages/server/tasks/files/sweep.ts`).

## Allowed upstream imports

- **Allowed:** `platform/files/{policy,store}`, `platform/db/schema/{chats,files}`, `platform/ports`, `contracts/files`, `radium-crypto`. No server-domain imports.

## Spec

- [Chatroom spec](../../../../openspec/specs/chatroom/spec.md) (attachments); secondary [Platform spec](../../../../openspec/specs/platform/spec.md) (files).

## Tests

- **Primary:** `chat-files.test.ts` (linking, store, sweep) — stays with the server suites in `packages/server/src/files/` as a host-composition test.

## Start here, not there

- Start in `chat-files.ts` for attaching files to a chat; do not start here for upload/download questions — transport is `platform/files/` plus the server's files routes.
- Do not read blob bytes outside `platform/files/store.ts`; authorization is `canReadFile`/`readableChats`, applied before bytes move.
