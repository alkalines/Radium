# Design: per-domain maps and enforced import boundaries

## Maps

Every top-level folder under `packages/server/src/` gets a `README.md` with the same sections: purpose (≤3 lines), start-here entry files (router/service/policy), allowed upstream imports, spec link, primary test file, and explicit start-here/not-there guidance. Writing the maps for all 28 folders (not only the 17 named domains) covers the platform pieces (`ports`, `db`, `secrets`, `trpc`, `http`, `logging`, `system`, `rate-limit`) plus `preferences`, `projects`, `importer`, and the `test/` harness, so no folder is unmapped. `AGENTS.md` gains a routing table (task keywords → first folder/files) under "Server domain maps and routing".

## Boundary tiers

The lint rule `code-quality/no-cross-domain-imports` (`tooling/oxlint/code-quality.mjs`, enabled as `error` for TypeScript files in `.oxlintrc.json`) resolves each import/export/dynamic-import specifier lexically against the importer's path under `packages/server/src/` and forbids imports into a higher tier:

| Tier                       | Domains                                                                                                           |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| 0 (platform/infra, lowest) | `ports`, `db`, `secrets`, `rate-limit`, `logging`, `system`, `trpc`, `live`, `jobs`, `http`, `workspaces`, `auth` |
| 1                          | `e2ee`, `files`, `preferences`, `projects`                                                                        |
| 2                          | `gateway`, `limits`, `subscriptions`                                                                              |
| 3                          | `chats`, `tools`, `usage`                                                                                         |
| 4                          | `workers`, `acp`                                                                                                  |
| 5 (sinks)                  | `telemetry`, `notifications`                                                                                      |

This encodes the proposal's DAG: workspaces/platform lowest; gateway above secrets/workspaces; chatroom above gateway; workers/acp above chatroom; telemetry/notifications as sinks that read from providers. Same-tier imports are allowed, so gateway-adjacent peers (`gateway`/`limits`/`subscriptions`) and chatroom peers (`chats`/`tools`/`usage`) may import each other. Root files (`env.ts`) are tier 0.

Exemptions, each deliberate:

- **Composition roots** — `trpc/router.ts`, `http/app.ts`, `http/services.ts`, `jobs/handlers.ts` wire every domain by design and are exempt as whole files.
- **Tooling/harness domains** — `importer/` (one-shot offline import spanning tables) and `test/` (test wiring) are exempt as whole domains; production code never imports them.
- **Type-only imports** — `import type` and all-type-specifier declarations create no runtime edge and are exempt (this is what lets routers use the `Services` type from `http/services` without a runtime cycle).
- Files outside `packages/server/src/` are not policed (the rule self-gates on the filename).

The built-in `eslint/no-restricted-imports` was rejected: it matches raw specifier strings, so depth variance (`../`, `../../`) and normalizable evasions (`../workspaces/../gateway/…`) escape it, and the DAG would be smeared across ~28 override blocks in JSON instead of one readable table.

## Existing violations: allowlist (task 2.2)

No runtime code moves in this change (proposal out-of-scope), so the upward runtime import statements in 15 files (14 production files plus `limits/limits.test.ts`, which asserts on the notification an alert creates) are explicitly allowlisted per file+target in the rule, each removed by its extraction change:

| Importer → target          | Files                                       | Why it exists today                                                          | Removed by                                                                             |
| -------------------------- | ------------------------------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `gateway` → `telemetry`    | `gateway/completions.ts`                    | Capture must record every routed attempt                                     | `extract-gateway-package` / `extract-observability-package` (capture behind jobs/port) |
| `chats` → `telemetry`      | `chats/router.ts`                           | Chat deletion enqueues telemetry GC in the same transaction                  | `extract-observability-package`                                                        |
| `chats` → `acp`            | `chats/router.ts`, `chats/turn.ts`          | ACP sessions are chat-bound (commands/policy)                                | `extract-chatroom-package` / `extract-agent-runtime-package`                           |
| `chats` → `workers`        | `chats/router.ts`                           | Worker selection/downlink for host tools + ACP wakeups                       | `extract-agent-runtime-package`                                                        |
| `tools` → `workers`        | `tools/runtime.ts`                          | Worker-provided chat tools join the turn tool set                            | `extract-agent-runtime-package`                                                        |
| `usage` → `workers`        | `usage/local.ts`                            | Local CLI usage is reported via machine procedures                           | `extract-agent-runtime-package`                                                        |
| `acp` → `notifications`    | `acp/interactions.ts`, `acp/lifecycle.ts`   | Permission events notify directly                                            | `extract-observability-package` (notify behind jobs outbox)                            |
| `chats` → `notifications`  | `chats/turn.ts`                             | Session-ended notification from the turn                                     | `extract-observability-package`                                                        |
| `limits` → `notifications` | `limits/events.ts`, `limits/limits.test.ts` | Limit alerts notify directly; the test asserts on the created notification   | `extract-observability-package` (test follows the production seam)                     |
| `e2ee` → `chats`           | `e2ee/directory.ts`, `e2ee/router.ts`       | Identity directory authorization + chat-key procedures under the e2ee router | `extract-chatroom-package`                                                             |
| `e2ee` → `workers`         | `e2ee/router.ts`, `e2ee/workspace-keys.ts`  | Roster changes must reach Workers (keys/downlink)                            | `extract-agent-runtime-package` / `extract-platform-package`                           |
| `auth` → `e2ee`            | `auth/auth.ts`                              | Sign-up hooks create sealed identity material in the auth transaction        | `extract-platform-package`                                                             |
| `workspaces` → `e2ee`      | `workspaces/members.ts`                     | Member removal destroys keys/epochs                                          | `extract-platform-package`                                                             |
| `workspaces` → `chats`     | `workspaces/members.ts`                     | Member removal revokes their chats' audience                                 | `extract-chatroom-package`                                                             |
| `workspaces` → `gateway`   | `workspaces/settings.ts`                    | Settings read validates the chosen default model is still routable           | `extract-gateway-package`                                                              |

New upward imports are errors; fixing one means removing its allowlist entry in the same commit, and `reportUnusedDisableDirectives` keeps stale suppressions from lingering (the allowlist table itself must be pruned when an entry's last import goes).

## Measurement (tasks 3.1–3.2)

Method: three fresh agents (new sessions, no prior conversation context) were each given one representative bug and restricted to the AGENTS.md routing section, the domain `README.md` maps it points to, and the specs those maps link — no grep/glob, no `.ts` reads. Each reported the files it opened, the first source files it would open, and its exact first edit target. Time-to-first-edit is recorded as the maps-only phase of one agent run each (no wall-clock instrumentation): in all three cases the correct first-edit file was identified as the 1st–2nd source file to open, after only the map/spec files below, with no repository-wide search.

| Task                                                              | Map/spec files opened before first source                                                                | First edit target identified                                                                              | Verdict                                                 |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Provider limit fix (stale OpenRouter snapshot)                    | 4 — AGENTS routing row, `limits/README.md`, gateway spec, `gateway/README.md` (second hop added nothing) | `limits/store.ts` `updateSnapshot` (via `poll.ts` `pollAndRecord`), else `limits/adapters/openrouter.ts`  | Correct seam; correctly avoided `meters.ts` per the map |
| ACP frame resume bug (wrong offset on reconnect)                  | 5 — AGENTS routing row, `acp/README.md`, `live/README.md`, ACP spec, Live Layer spec                     | `acp/stream.ts` `acpStream` resume handling, then `live/log.ts` read range                                | Correct files; ownership handoff unclear (below)        |
| Chat title bug (title never updates; title-model setting ignored) | 5 — AGENTS routing row, `chats/README.md`, chatroom spec, `workspaces/README.md`, workspaces spec        | `chats/titles.ts` auto-title generation/model selection, via `chats/turn.ts` and `workspaces/settings.ts` | Correct files, including the settings detour            |

Circles that persist at specific seams (fed into the extract-* designs):

- **`limits` ↔ `gateway` (same tier):** credential creation (`gateway/credentials.ts`, `insertCredential` creates limit rows) vs limit production (`limits/poll.ts`/`store.ts`) still reads as a mutual pointer; the gateway map contributed nothing on polling. `extract-gateway-package` should state whether limits is a gateway subdomain or a peer, and who owns the snapshot write.
- **`acp/stream.ts` ↔ `live/log.ts`/`subscription.ts`:** no map stated who parses `lastEventId`, who owns the inclusive/exclusive offset boundary, or what happens on an old-epoch reconnect vs a retained-floor reset. Patched into the maps during this measurement (`acpStream` parses and delegates to `followLog`; `readLog` owns the range; `liveSubscription` owns `sync`/`reset`); `extract-agent-runtime-package` should confirm that split, and the ACP spec's missing reset/old-epoch semantics is a spec gap to close in that change.
- **`chats/titles.ts` ↔ `workspaces/settings.ts`:** neither map named the title functions or connected `settings.titleModel` (written/validated in workspaces) to title generation. Patched into the maps (`generateChatTitle`, `titleModelFor`); `extract-chatroom-package` should keep title-model selection with title generation or define it as a port.
- **General:** maps named files but not functions, so every agent's exact edit symbol had to be confirmed on first opening the target file. The three patched maps now name the key functions (`pollAndRecord`/`updateSnapshot`, `acpStream`/`followLog`/`readLog`, `generateChatTitle`/`titleModelFor`); remaining maps should gain function names opportunistically when touched, not in a big-bang pass.
