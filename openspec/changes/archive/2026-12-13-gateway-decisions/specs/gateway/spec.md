# Gateway spec delta

## ADDED Requirements

### Requirement: The Gateway serves Decisions and Extractions surfaces

`POST /api/gateway/v1/decisions` SHALL accept `{model, state, questions}` for a routable decisions model and answer one typed answer per question; `POST /api/gateway/v1/extractions` SHALL accept the same envelope with typed `fields` and answer one field answer per field. Both SHALL validate bounds explicitly, use the completions status mapping, dispatch only to decisions-capable providers (others fail over as capability errors), and record one `decisions`-kind usage row per committed call.

#### Scenario: Decisions call returns typed answers and settles once

- **WHEN** a client asks a `choice` and a `noul` question about a ticket state against a fake decisions upstream
- **THEN** the response carries the winning choice with its probability map and the noul probability verbatim, and exactly one `decisions`-kind usage row exists

#### Scenario: Chat model on a decisions surface is refused

- **WHEN** a client sends a decisions request naming a chat model slug
- **THEN** the Gateway answers 400 naming the type mismatch and contacts no upstream

#### Scenario: Opted-in capture stores full decisions inputs and answers

- **WHEN** capture is enabled for the key's workspace with input and output recording on, and a decisions call carries image assets
- **THEN** the captured request holds the full sealed state including the complete asset payloads and the full sealed answers (no truncation), the row reads as kind `decisions` in Gateway Logs, and with either record flag off the corresponding side is stored as fingerprints/metadata only

#### Scenario: Usage prefers reported cost

- **WHEN** the upstream reports a cost in its usage block
- **THEN** the recorded row carries that reported cost, and falls back to the catalogue pricing estimate when no cost is reported

#### Scenario: Estimate fields are served where supported

- **WHEN** a client sends an `estimate` or `forecast` field to a model routed through a provider that supports those field types
- **THEN** the response carries the distribution answer as the upstream produced it, and on a provider without support the attempt fails over as a capability error before any upstream call

### Requirement: Refusals and missing answers pass through, never coerced

A per-question `refusal` answer, a field answer with `value: null`, and a question key absent from `answers` SHALL be returned exactly as the upstream produced them. The Gateway SHALL NOT convert a refusal or absence into `false`, a zero score, or an empty winner, and SHALL NOT fail the whole request because one question was refused while others were answered.

#### Scenario: One refusal does not poison sibling answers

- **WHEN** the upstream answers one question and refuses another
- **THEN** the Gateway returns both answers unchanged with 200, and the answered question's typed fields are readable exactly as upstream sent them

### Requirement: Decisions models are a catalogue type of their own

The catalogue SHALL classify System One decision models as type `decisions`, routable only through the decisions/extractions surfaces and excluded from chat and embedding listings; completions or embeddings naming one SHALL be refused with the explicit type-mismatch 400. Import SHALL classify decision models as this type by default while keeping the type editable before submission.

#### Scenario: Decisions model never appears as a chat model

- **WHEN** a decisions model is imported and credentialed
- **THEN** it is absent from `/v1/models`, `/api/anthropic/v1/models`, and `gateway.models.available`, and a completion naming it answers 400 without upstream contact
