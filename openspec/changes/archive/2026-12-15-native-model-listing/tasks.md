# Tasks

## 1. Contracts and schema

- [x] 1.1 Add `packages/contracts/src/gateway/discovery.ts` with the normalized discovered-model wire schema (upstream id required, all other fields optional) and export it from the gateway contracts surface; verify with `bun run --cwd packages/contracts typecheck` and a zod parse test over one fixture per adapter shape.
- [x] 1.2 Add optional `availability: "unavailable"` to `providerModelSchema` without changing stored-snapshot reads; verify a legacy snapshot fixture without the field still parses and normalizes identically in contracts tests.
- [x] 1.3 Add `provider_model_sync` and `workspace_models` tables to `packages/gateway/src/db/schema/gateway.ts`, regenerate migrations with `bun run --cwd packages/server db:generate`, and verify `bun run --cwd packages/server typecheck` passes against the generated schema.

## 2. Discovery, matching, sync, and routable availability (packages/gateway)

- [x] 2.1 Implement `gateway/discovery.ts`: per-adapter native listing fetch (OpenAI, OpenAI-compatible, OpenRouter, Anthropic, Google) with stored-credential auth, full paging, timeouts and page/model caps, unsupported reporting for subscription/local adapters; verify with fake-fetch unit tests asserting auth headers, paging termination, and that no credential value appears in thrown errors.
- [x] 2.2 Implement conservative catalogue matching (exact slug, models.dev crosswalk via `catalogue_provider`, unambiguous bare-id) plus fill-empty models.dev enrichment for bare listings; verify with unit tests covering each match tier, an ambiguous bare id falling back to candidate, and enrichment never overwriting non-empty pricing/context.
- [x] 2.3 Implement `syncProviderModels`: complete-listing fetch outside the transaction, then one row-locked apply (create matched offers, flip availability, store listing/sync state, failures/backoff only on error) honoring suppressed ids and invalidating gateway configuration; verify with gateway tests against `radium_test` and a fake upstream covering assignment, delist/relist recovery, failed-sync no-op, and removed-offer non-resurrection.
- [x] 2.4 Exclude unavailable offers in `resolveRoutableProviders`, `listRoutableModels`, and `routableModelSlugs` so listings, picker, routing, and default/title validation share the one definition; verify a delisted model is unroutable and unlisted everywhere while a legacy never-synced offer stays available.

## 3. Procedures and scheduling (packages/gateway, packages/server)

- [x] 3.1 Add owner-only `gateway.models.register` (offer-less catalogue registration reusing `ensureGlobalModels`) and an authors listing, and record `workspace_models` rows from register, import, addModels, and candidate acceptance; verify duplicate-slug registration keeps the first global record and non-owners are refused.
- [x] 3.2 Add owner-only `gateway.providers.syncModels` enqueueing `gateway:sync-provider` in the mutation transaction (handler factory in the gateway package, registered in `packages/server/src/jobs/handlers.ts`, wake after commit), suppression writes in `removeModel`, suppression clearing in `addModels`, and `setModelAutoManaged`; verify with tests that sync is deduped per provider, removed offers stay removed after sync, and manual offers clear suppression.
- [x] 3.3 Add due-claim `runModelSync` on `GatewayService` (bounded batch, lease via `nextSyncAt`, +24h success interval, capped exponential backoff) and the `gateway:models-sync` Nitro task wired in `packages/server/nitro.config.ts`; verify with a due-claim test and `bun run --cwd packages/server typecheck`.
- [x] 3.4 Surface per-provider sync state (last success, last error, next due) and per-offer availability plus derived candidates in owner-facing gateway outputs without leaking credential-derived errors to members; verify output-schema tests and that member-facing model outputs carry no sync error text.

## 4. Outbound compatible listings (packages/gateway)

- [x] 4.1 Extract the three listing builders in `http.ts` and add single-model retrieval (`/api/openai/v1/models/{id}`, `/api/anthropic/v1/models/{id}`, `/api/google/v1beta/models/{name}`, unified `/api/v1/models/{id}`) answering in each surface's envelope; verify with HTTP tests per surface for a routable model and for unknown/unroutable ids.
- [x] 4.2 Add OpenRouter-style limit/offset paging to the OpenAI-shaped listing, derived Anthropic `capabilities`/`lifecycle`, and Google generation defaults where the catalogue knows them; verify the existing multi-protocol and gateway suites pass unchanged plus new paging/fields tests.

## 5. Web model-first UI (apps/web)

- [x] 5.1 Add the Gateway → Models settings page (`ModelsPanel`, `models` route section, sidebar subgroup entry) listing one row per workspace-registered/offered model in selector anatomy (lab logo, gray lab name, model name, provider logos) with distinguishable registered/available/unavailable/candidate states; verify with `bun run --cwd apps/web vite:build` and component tests.
- [x] 5.2 Rework registration into one model-first dialog (manual, inverted-by-model models.dev, discovery candidates) with the Authors popup at the top for filtering and author correction before submit; verify tests that a corrected derived author is what registers, duplicates collapse to one model, and cancel registers nothing.
- [x] 5.3 Add model detail actions (offers with availability, manual add/edit offer reusing the existing forms, remove offer, automatic-management toggle, sync now) and provider-row sync state/results on the Providers page; verify tests that assignment results and sync failures render without changing model rows.

## 6. Verification

- [x] 6.1 Run `openspec validate --all --strict` and confirm the change validates with its gateway and interface-design deltas.
- [x] 6.2 Run root `bun run typecheck`, scoped lint/format checks (`bun run lint` / `bun run format:check` on touched paths), and the gateway/server/web test suites; report exactly which ran, noting Docker-backed integration checks as blocked on the user's `bun run dev:services` if the services are not up.

## 7. Model management feedback

- [x] 7.1 Distinguish explicit workspace registrations from sync-only offers and collapse provider discoveries by default with counts and search.
- [x] 7.2 Replace the provider-specific manager with the provider-filtered Models page, move availability sync to the offer editor with explanatory copy, and verify selection, visibility and manual control.

## 8. Unified wizard and provider access

- [x] 8.1 Add owner-controlled provider/model exclusions across routing, sync and validation; support atomic registration with reviewed provider offers and verify isolation and rollback.
- [x] 8.2 Merge models.dev and all native listings into one model-first selection, with per-connection upstream IDs, editable defaults, fallback and review in a Local AI-style wizard.
- [x] 8.3 Expose global and per-model access in Providers and Details, verify the UI and run focused integration checks, build, typecheck and OpenSpec validation.

## 9. Simplify model browsing

- [x] 9.1 Merge assigned and registered rows, summarize terms and move discoveries exclusively to Add model.
- [x] 9.2 Default the wizard to workspace availability with independent model and provider filters; verify both views.

- [x] 9.3 Limit model row prices to standard rates and verify fallback for offers without a standard tier.

- [x] 9.4 Show a single standard price pair even when providers quote different rates.

## 10. Unified provider management (apps/web)

- [x] 10.1 Merge credential pools into Providers and route old links there.
- [x] 10.2 Replace the filtered page from 7.2 with a scoped models dialog, move Sync now into the overflow menu and remove routine sync captions.
- [x] 10.3 Check credential and model rendering, web tests, build and strict OpenSpec validation.
- [x] 10.4 Open credential management from the status line and overflow menu, and verify connection states and saved counts.

## Workflow follow-up

- Archive the change after implementation review so the deltas merge into `openspec/specs/gateway/spec.md` and `openspec/specs/interface-design/spec.md`, then verify the archived specs.
