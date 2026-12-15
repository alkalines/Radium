# Spec Delta

## MODIFIED Requirements

### Requirement: Settings has a 240px sidebar with Account following the user and workspace subgroups

Settings SHALL have a 240px sidebar with `Back to app`, a small search field, then the Account section following the user and the workspace section headed by the Workspace switcher as a full-width side-column-shaped row, its pages in labelled subgroups; search SHALL hide subgroups without matches and icons SHALL be lucide in `text-muted-foreground`.

#### Scenario: Searching Settings for a page

- **WHEN** the user types in the Settings search field
- **THEN** only subgroups with matches remain visible — Account (Account, Security, Better Auth UI plugin pages, then Models holding the user's pinned and hidden models and Notifications holding categories, sounds, this device's permission and Web Push, and push devices) and the workspace groups Workspace (General, Workers), Gateway (Models, Providers, Credentials, Routing, API keys), Chat (Chat defaults, Tools), Observability (Activity, Logs, Telemetry) under the `<tile> Workspace: <name> ⌄` switcher heading with the tile aligned with the page icons — and wide data pages (Activity, Logs, Telemetry) MAY exceed the 760px column

## ADDED Requirements

### Requirement: The Gateway Models page lists models, not providers

Settings → Gateway → Models SHALL list one row per model this workspace has registered or been offered, each row showing the lab logo, the lab name in gray, the model name, and the logos of the providers that offer it in this workspace, following the model selector's row shape. The Providers page remains the place for provider connections; unavailable models SHALL have muted, struck-through names with accessible Details.

#### Scenario: One row per model across providers

- **WHEN** a model is offered through two providers in this workspace
- **THEN** the page shows a single row for the model with both providers' logos, not one row per provider

#### Scenario: Model states are distinguishable

- **WHEN** the owner views models that are registered but unoffered, offered and available, and offered but marked unavailable by sync
- **THEN** the row shows one pair of standard input and output rates per million tokens from the first active offer (first saved offer if unavailable), plus context. Unknown rates are distinct from free rates.

#### Scenario: Browsing without discovery clutter

- **WHEN** an owner opens Models
- **THEN** Available Models combines registered and sync-assigned models in one visible list. Unregistered discoveries appear only in Add model.

### Requirement: The Authors popup governs every registration source

Model registration SHALL put an Authors popup at the top of the flow listing the distinct authors in the current candidate set with their logos; choosing authors filters the list, and each author identity MUST be confirmable or correctable (name, and a new author where the derived one is wrong) before registration submits. Cancelling the flow MUST register nothing.

#### Scenario: Correcting an unknown author before registering

- **WHEN** a candidate model's author was derived from an unfamiliar upstream prefix and the owner corrects the author name in the popup
- **THEN** the model registers under the corrected author and the uncorrected derived name is not stored for it

#### Scenario: Filtering by author

- **WHEN** the owner picks one author in the popup
- **THEN** only that author's models remain in the registration list

### Requirement: Registration starts from the model across all sources

Adding a model SHALL offer manual registration, models.dev browsing deduplicated per model with its offering providers shown, and provider discovery candidates, in one model-first flow. A pick alone writes nothing. The owner SHALL review provider choices before confirming any offers.

#### Scenario: Catalogue pick registers one model

- **WHEN** the owner picks a model offered by several models.dev providers and confirms registration
- **THEN** one catalogue model is registered and only offers confirmed in the provider step are added

#### Scenario: Discovery candidate registers like any other model

- **WHEN** the owner accepts a sync candidate whose upstream model is not yet in the catalogue
- **THEN** the model registers under the author shown for the candidate and becomes offerable through that provider

### Requirement: Provider screens show assignment, sync, and manual paths

The Providers page SHALL keep connection management and, after a provider is added or synced, show how many offers were assigned, how many candidates await registration, and the last sync result. Model and provider views SHALL expose sync-now, each offer's availability, manual add or edit of an offer, removal, and the automatic-management toggle, with sync failures shown inline and never presented as model removals.

#### Scenario: Assignment result after adding a provider

- **WHEN** an owner adds a provider with a native listing and registered models match it
- **THEN** the confirmation names the assigned models' count and any candidates, and those models are routable through the provider without further picking

#### Scenario: Listing-less provider leads to manual addition

- **WHEN** an owner opens a provider with no native listing
- **THEN** the view offers manual per-model addition as the way to add offers and does not claim a sync found nothing

#### Scenario: Sync failure is shown as a sync failure

- **WHEN** a manual or scheduled sync fails
- **THEN** the owner view shows the failure and the last successful sync time, and no model row changes state because of the failure

#### Scenario: Managing a provider's models

- **WHEN** an owner opens the models of a provider
- **THEN** the same Models page is filtered to that connection, with a way to clear the filter and add offers from registered models
- **AND** the offer editor explains how syncing availability follows upstream listings and how to keep availability under manual control; model rows have no automatic-management switch

### Requirement: Add model uses a unified wizard

The wizard SHALL follow Model, Configure, Providers, Review. Models.dev supplies the preferred identity, metadata and price suggestions for overlapping models. All providers’ native discoveries remain searchable together, including models missing from models.dev. Distinct connections keep their own upstream IDs. Owners can correct the author, model ID, type, limits and per-provider prices, or enter a model manually when automatic lookup fails. Back retains edits; cancellation writes nothing.

#### Scenario: Choosing a model across listings

- **WHEN** two connections list a model found on models.dev and one also lists an unknown model
- **THEN** the picker presents the known model once with the models.dev defaults and both connections, plus the unknown model as an editable choice

#### Scenario: Reviewing access

- **WHEN** an owner configures a model and chooses which providers may serve it
- **THEN** review shows the choices before saving and Details exposes the per-model controls separately from the workspace-wide provider state and availability sync

#### Scenario: Browsing the workspace catalogue

- **WHEN** an owner opens Add model
- **THEN** only models available through enabled connected providers and only configured provider logos appear initially
- **AND** separate switches reveal unavailable models and unconfigured providers independently, including in search results
