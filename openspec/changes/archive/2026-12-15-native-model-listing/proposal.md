# Native model listing and model-first registration

## Why

Model registration today starts from a provider picked out of the models.dev catalogue in the browser, offers are static snapshot rows that are never re-checked upstream, and a model a provider delists stays routable (failing at call time) while a newly listed model stays invisible until a manual catalogue refresh. Registration should start from the model, and availability should follow the provider's own native model listing instead of a third-party catalogue snapshot.

## What Changes

- The Add model wizard merges models.dev and native listings, suggests editable defaults, and asks which connections may serve the model before saving. Owners can disable a connection workspace-wide or for one model in Details.

- Catalogue models can be registered independently of any provider — manually, from the models.dev catalogue presented model-first (deduplicated across providers), or from provider discovery candidates — and authors are confirmed or renamed in a popup at the top of that flow instead of a buried rename section.
- A provider is added independently as a connection (adapter, endpoint, credential); when its native listing is known, the Gateway automatically assigns an offer for each catalogue model the listing matches, so adding a provider makes its models available without re-picking them per provider.
- The Gateway gains server-side native model discovery per supported adapter (OpenAI, OpenAI-compatible, OpenRouter, Anthropic, Google), fetching each upstream's own model listing with the workspace's stored credential; credentials never leave the server and discovery never runs on the generation path.
- A scheduled sync plus a manual sync action diff each provider's native listing against its offers: newly listed catalogue matches gain offers, offers whose model vanished upstream are marked unavailable and leave the routable set while remaining in the snapshot for recovery, and a failed or partial sync changes nothing. An offer the owner removed is not resurrected by a later sync.
- Providers without a native listing keep today's manual per-model offer addition, and auto-assignment can be turned off for a model/provider pair, falling back to the same manual mode.
- models.dev stops being the registration source for supported adapters and remains an enrichment/fallback source: it fills pricing, context, and authorship gaps left by bare native listings and still serves browsing of providers the Gateway cannot connect to natively.
- Settings gains a model-first Models page under Gateway (lab icon, gray lab name, model name, serving-provider logos, Authors filter popup); Providers combines connections, credential pools and a per-provider models dialog.
- Outbound listings are strengthened to their native compatible shapes: single-model retrieval on each surface, Anthropic `capabilities`/`lifecycle` where the catalogue knows them, OpenRouter-compatible pagination and filtering on the OpenAI-shaped listing, and fuller Google model fields, all still over the one routable-set definition.
- **BREAKING**: the routable-set definition gains upstream availability, so a model whose only offers a successful sync found absent upstream stops being listed and routable until a later sync sees it again or the owner acts; offers recorded before this change carry no availability state and read as available.

## Capabilities

### New Capabilities

- None. The Gateway capability absorbs discovery, sync, and the outbound listings, and the interface-design capability absorbs the model-first registration screens.

### Modified Capabilities

- `gateway`: the routable-set requirement gains sync availability; new requirements cover model-first catalogue registration, provider auto-assignment from native listings, scheduled and manual sync semantics, and the strengthened per-surface model listings.
- `interface-design`: Settings gains a model-first Models page and registration flow (manual, catalogue, and discovered models with an Authors popup) alongside the existing Providers page.

## Impact

- `packages/gateway`: a discovery service beside `connector.ts` (per-adapter native listing fetch with stored credentials), sync state and a due-time sync job in the limits-poll pattern wired through the host's job handlers, availability in `routable.ts` and every listing that consumes it, single-model routes and richer listing fields in `http.ts`, and owner procedures for catalogue registration, provider sync, and manual offers.
- `packages/contracts`: the provider offer gains availability state, catalogue registration gains an offer-less global-model input, and discovery results get shared wire types; models.dev mapping stays for enrichment.
- `packages/server`: job handler registration and service wiring only; no new process or hosted service.
- `apps/web`: the new Models page and model-first registration dialogs under `components/gateway/`, reusing `ModelList` rows; the Providers page and existing dialogs are adjusted, not removed.
- Database: sync state for providers (last result, next due sync, remembered upstream ids and owner removals) in the gateway schema fragment with a generated migration; provider snapshots are `jsonb` and tolerate the additive offer field.
- No new dependencies: native listings are plain authenticated `GET`s over each adapter's existing base URL and credential shape.

## Out of scope

- Removing models.dev where it is still the only source (unsupported providers, ACP usage pricing resolution) and the Radium Local AI/Worker registration path, which already discovers models natively from engines.
- Vertex AI and other OAuth/service-account adapters, and any provider whose listing needs a credential shape the workspace does not already store.
- Auto-deleting offers, models, or authors on sync, and upstream calls from the generation path to check availability.
- Per-model pricing negotiation beyond what a native listing or the models.dev enrichment reports.
