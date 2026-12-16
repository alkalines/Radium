# Spec Delta

## MODIFIED Requirements

### Requirement: Settings has a 240px sidebar with Account following the user and workspace subgroups

Settings SHALL have a 240px sidebar with `Back to app`, a small search field, then the Account section following the user and the workspace section headed by the Workspace switcher as a full-width side-column-shaped row, its pages in labelled subgroups; search SHALL hide subgroups without matches and icons SHALL be lucide in `text-muted-foreground`.

#### Scenario: Searching Settings for a page

- **WHEN** the user types in the Settings search field
- **THEN** only subgroups with matches remain visible — Account (Account, Security, Better Auth UI plugin pages, then Models holding the user's pinned and hidden models and Notifications holding categories, sounds, this device's permission and Web Push, and push devices) and the workspace groups Workspace (General, Workers), Gateway (Models, Providers, Routing, Limits, API keys), Chat (Chat defaults, Tools), Observability (Activity, Logs, Telemetry) under the `<tile> Workspace: <name> ⌄` switcher heading with the tile aligned with the page icons — and wide data pages (Activity, Logs, Telemetry) MAY exceed the 760px column

### Requirement: Credentials MUST stay masked in Settings Rows

Credential Rows MUST stay masked and SHALL never show secret values.

#### Scenario: Opening the Credentials list

- **WHEN** an owner manages credentials from a provider Row
- **THEN** only that connection’s credentials appear, with masked previews and no stored secret values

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

Providers SHALL combine connection and credential management in one Row per connection. Only the Row’s overflow menu offers Sync now for supported enabled providers. Rows SHALL omit routine sync captions, timestamps and manual-only notices. Model Details SHALL retain availability, manual offer editing, removal and automatic management.

#### Scenario: Manage credentials alongside models

- **WHEN** an owner opens Providers or follows the former Credentials URL
- **THEN** each connection shows a green Available, red Unavailable or neutral Disabled indicator and the saved credential count where applicable
- **AND** selecting the status line or `Manage credentials` in the overflow menu opens the same connection’s credential dialog, including when no credentials are saved

#### Scenario: A provider loses its connection

- **WHEN** a provider has no enabled credentials or is disconnected
- **THEN** its status reads Unavailable, unless the workspace has switched it off, in which case Disabled takes precedence

#### Scenario: Assignment result after adding a provider

- **WHEN** an owner adds a provider with a native listing and registered models match it
- **THEN** the provider’s models dialog shows the assigned count and any candidate count, and those models are routable through the provider without further picking

#### Scenario: Listing-less provider leads to manual addition

- **WHEN** an owner opens a provider with no native listing
- **THEN** the view offers manual per-model addition as the way to add offers and does not claim a sync found nothing

#### Scenario: Sync failure is shown as a sync failure

- **WHEN** a manual or scheduled sync fails
- **THEN** the owner view shows the failure in the provider’s models dialog, and no model row changes state because of the failure

#### Scenario: Managing a provider's models

- **WHEN** an owner opens the models of a provider
- **THEN** a searchable dialog opens over Providers with only that connection’s offers, Details and a way to add offers from registered models; closing it returns to the same list without navigation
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
