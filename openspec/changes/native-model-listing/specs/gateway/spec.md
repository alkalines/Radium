# Spec Delta

## MODIFIED Requirements

### Requirement: The routable set has one definition

A provider is routable for a model iff it is enabled, not deleted, allowed for the model, offers it, the offer is not marked unavailable by the provider's last successful native-listing sync, and it has at least one enabled credential. `resolveRoutableProviders`, `gateway.models.available`, every surface's models listing, and default/title-model validation MUST all use this one condition. An offer with no recorded sync result reads as available.

#### Scenario: Tombstoned provider disappears everywhere

- **WHEN** an owner tombstones a provider
- **THEN** it is absent from `/v1/models`, from `gateway.models.available`, and completions to its models fail as unroutable

#### Scenario: Unavailable offer disappears everywhere

- **WHEN** a successful sync finds a model absent from the provider's native listing and marks its offer unavailable
- **THEN** the model is absent from every listing and the picker for that provider, and a completion naming it fails as unroutable when no other provider offers it

## ADDED Requirements

### Requirement: Catalogue models register independently of providers

An owner SHALL be able to register a global catalogue model without creating any provider offer — manually, from the models.dev catalogue, or by accepting a provider discovery candidate — and registration alone MUST NOT make the model routable or listed anywhere. Registration supplies the model's author identity, creating the author on first use, and an already-registered model slug is never replaced by a later registration.

#### Scenario: Manual registration without a provider

- **WHEN** an owner registers a model manually and creates no offer for it
- **THEN** the model exists in the catalogue the owner's model views show, and it appears in no model listing, picker, or routing until a provider offers it

#### Scenario: Duplicate registration keeps the first record

- **WHEN** an owner registers a model whose slug already exists in the catalogue
- **THEN** the existing catalogue record is kept unchanged and the duplicate registration does not rewrite its name, author, or type

#### Scenario: Catalogue registration deduplicates across catalogue providers

- **WHEN** the same model is offered by several models.dev providers and an owner registers it from the catalogue
- **THEN** exactly one catalogue model results, regardless of which catalogue provider entry the owner picked

### Requirement: Providers auto-assign offers for listed catalogue models

When a provider with a native model listing is added or synced, the Gateway SHALL create an offer for each upstream model id that matches a registered catalogue model, using the upstream id the provider expects. Upstream ids with no catalogue match MUST surface as owner-visible candidates and MUST NOT become routable until their model is registered; catalogue models absent from the listing get no offer from that provider.

#### Scenario: Adding a provider makes its registered models available

- **WHEN** an owner adds a provider whose native listing includes upstream ids matching models already in the catalogue
- **THEN** each match is offered through that provider and routable through it once the provider has an enabled credential, without the owner picking models per provider

#### Scenario: Unmatched upstream model stays a candidate

- **WHEN** a sync lists an upstream model with no catalogue match
- **THEN** the owner can register it from the candidate, and until then it is absent from listings, pickers, and routing

#### Scenario: Catalogue model the provider does not list gets no offer

- **WHEN** a sync lists no upstream id matching a registered catalogue model
- **THEN** that provider offers nothing for the model and the model remains registered for other providers

### Requirement: Native discovery uses stored credentials server-side

Native listing fetches SHALL run owner-only on the server with the provider's stored enabled credential, MUST NOT run in the browser or on the generation path, and credential values MUST NOT be returned to any client. Without an enabled credential discovery is not attempted and nothing changes; a provider with no native listing reports unsupported instead of failing registration.

#### Scenario: Sync without a credential changes nothing

- **WHEN** an owner syncs a provider that has no enabled credential
- **THEN** no upstream call is made, offers keep their previous state, and the provider reads as not connected

#### Scenario: Non-owner cannot discover or sync

- **WHEN** a workspace member who is not the owner requests a sync or a catalogue registration
- **THEN** the request is refused and no upstream listing is fetched

#### Scenario: Listing-less provider reports unsupported

- **WHEN** an owner syncs a provider whose adapter has no native listing
- **THEN** the sync reports unsupported, manual offer addition remains available, and no offer's availability changes

### Requirement: Successful syncs maintain availability and failures change nothing

A complete successful sync SHALL mark offers whose upstream id is absent as unavailable and offers present again as available, recover excluded offers without owner action, and never delete offers, models, or authors. A failed or partial sync MUST change no availability. An offer the owner removed MUST NOT be recreated by a later sync that still lists its upstream id, and scheduled syncs MUST NOT block or alter generation requests.

#### Scenario: Delisted model leaves routing but stays configured

- **WHEN** a successful sync no longer lists a previously offered upstream id
- **THEN** the offer reads unavailable in the owner's views, leaves the routable set, and returns to available on a later sync that lists the id again

#### Scenario: Failed sync keeps prior availability

- **WHEN** a sync fails upstream or ends before the full listing is read
- **THEN** every offer keeps the availability its last successful sync recorded

#### Scenario: Removed offer is not resurrected

- **WHEN** an owner removes an offer and a later sync still lists that upstream id
- **THEN** no offer is recreated for that model on that provider

### Requirement: Manual offers and auto-management opt-out remain available

An owner SHALL be able to manually add and edit an offer (upstream id, limits, pricing) for any model/provider pair, including providers without a native listing. Automatic management MUST be disableable per model/provider pair: while disabled, sync neither creates an offer nor changes the availability of a manually maintained one.

#### Scenario: Manual offer on a listing-less provider routes normally

- **WHEN** an owner manually adds an offer on a provider with no native listing
- **THEN** the model is routable through that provider exactly as an auto-assigned offer is, and syncs never mark it unavailable

#### Scenario: Opted-out pair is left alone by sync

- **WHEN** automatic management is disabled for a model on a provider and a sync lists or omits its upstream id
- **THEN** no offer is created for the pair and an existing manual offer keeps the state its owner set

### Requirement: models.dev enriches native listings without overriding them

Where a native listing reports pricing, context, or authorship, those values win for the created or refreshed offer. Where the listing is bare, models.dev values for the same model MAY fill the gaps at assignment or refresh, but enrichment MUST NOT make an unlisted model available, replace owner-edited values, or substitute a different model.

#### Scenario: Bare listing inherits catalogue enrichment

- **WHEN** a provider's native listing carries only upstream ids and the matched catalogue model has models.dev pricing and context
- **THEN** the assigned offer carries that pricing and context instead of unknown values

#### Scenario: Enrichment does not resurrect a delisted model

- **WHEN** a model has models.dev data but a successful sync no longer lists it upstream
- **THEN** its offer stays unavailable regardless of the enrichment

### Requirement: Each surface serves single-model retrieval

Each model-listing surface SHALL also serve single-model retrieval for a routable model in that surface's own shape, answering with the surface's error envelope when the model is unknown or not routable. A model that is registered but not currently routable MUST NOT be retrievable or disclosed.

#### Scenario: Single routable model on each surface

- **WHEN** a client retrieves one routable model by id on the OpenAI-shaped, Anthropic, and Google surfaces
- **THEN** each answer carries that model's native fields for the surface and nothing about other workspaces' configuration

#### Scenario: Unroutable model is not disclosed

- **WHEN** a client retrieves a registered model no enabled provider currently offers availably
- **THEN** the surface answers its not-found error and the model appears in no listing

### Requirement: Listings carry native fields and OpenRouter-style paging

The Anthropic listing SHALL include the model's capabilities and lifecycle where the catalogue knows them, the Google listing SHALL carry the model's generation limits, supported methods, and known defaults, and the OpenAI-shaped listing SHALL honor OpenRouter-style limit/offset paging over the same routable set.

#### Scenario: OpenAI-shaped listing pages like OpenRouter

- **WHEN** a client pages the OpenAI-shaped listing with limit and offset
- **THEN** successive pages cover the routable set once each and an out-of-range page size is refused explicitly

### Requirement: Sync state is owner-visible

The owner's provider and model views SHALL show, per provider, the last successful sync time and the last sync result or error, and per offer whether it is available, unavailable, or never synced. Members MUST NOT see credential-derived sync errors beyond the model availability the routable set already shows them.

#### Scenario: Owner sees why a model vanished

- **WHEN** a model stops being routable because a sync marked its only offer unavailable
- **THEN** the owner's model view names the provider and its last successful sync, while members see only that the model is unavailable to pick

#### Scenario: Repeated sync failures stay visible without routing impact

- **WHEN** scheduled syncs for a provider fail repeatedly
- **THEN** the owner view shows the failure and its recency, and generation through existing offers is unaffected

### Requirement: Provider and model routing controls are independent

Owners SHALL be able to turn a provider off for the whole workspace or for a specific model. Both decisions persist independently of sync availability, offer edits and credential state. A disabled provider MUST NOT be used for routing or native listing sync. A disabled pair MUST NOT be routed or auto-assigned even when a later listing contains the model. Neither control deletes configuration.

#### Scenario: Disabling just one route

- **WHEN** an owner disables a provider for one model and sync runs again
- **THEN** the provider stays excluded for that model, its other models and the model’s other providers remain usable, and re-enabling the pair restores otherwise available offers

#### Scenario: Disabling a connection

- **WHEN** an owner disables a provider for the workspace and later enables it again
- **THEN** no route uses it while disabled, and its per-model restrictions are retained when enabled again

### Requirement: Register a model with reviewed provider choices

An owner MAY include provider choices with registration. The Gateway SHALL apply registration, explicitly requested offers, and exclusions together or none at all. Unchecked providers do not gain offers. A global catalogue entry remains insert-only and registering without provider choices remains supported.

#### Scenario: Failing to save a reviewed connection

- **WHEN** a provider is removed before the owner confirms the wizard
- **THEN** registration fails without saving any part of the wizard
