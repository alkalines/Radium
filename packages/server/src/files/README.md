# files

The sealed-blob file store: upload/download over HTTP and tRPC multipart, blob-port bytes with metadata rows, per-chat read policy, linking attachments into sealed chat messages, and sweeping unreferenced pending uploads after 24 hours.

## Start here

- **Entry router:** `router.ts` (`filesRouter`, multipart via tRPC).
- **Entry HTTP:** `routes.ts` (`filesRoutes`, `limitUploadBody`; `/api/files/*` mounted in `http/app.ts`).
- **Policy:** `policy.ts` (`readableChats`, `canReadFile`).
- **Services:** `store.ts` (`saveFile`, `readFileBytes`), `chat-files.ts` (`linkChatFiles`, `inlineStoredFiles` — consumed by chats), `sweep.ts`, `fixtures.ts` (sealing test fixture living in the prod tree).

## Allowed upstream imports

- **Allowed (tier 1 → tier 0):** `auth/session`, `workspaces/access`, `db`, `ports`, `trpc`; the `http/services` import in `routes.ts` is type-only (`Services`). No allowlisted exceptions.

## Spec

- [Platform spec](../../../../openspec/specs/platform/spec.md) (files); secondary [Chatroom spec](../../../../openspec/specs/chatroom/spec.md) (attachments).

## Tests

- **Primary:** `files.test.ts`; **also:** `chat-files.test.ts` (linking, store, sweep).

## Start here, not there

- Start in `policy.ts` for access questions and `router.ts`/`routes.ts` for transport questions; do not start in `chat-files.ts` unless the task is about attaching files to a chat — that is the chats-facing seam, second hop.
- Do not read blob bytes outside `store.ts`; authorization is `canReadFile`, applied before bytes move.
