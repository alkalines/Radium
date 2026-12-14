# Gateway spec delta

## ADDED Requirements

### Requirement: Unified /api/v1 namespace aliases the protocol surfaces

`POST /api/v1/chat/completions`, `POST /api/v1/responses` and `POST /api/v1/messages` SHALL serve the same handlers, authentication, usage and capture as their namespaced counterparts. `GET /api/v1/models` SHALL answer the Anthropic shape when an `anthropic-version` header is present, the OpenAI shape otherwise. Existing namespaced routes SHALL remain unchanged.

#### Scenario: Responses call on the unified namespace

- **WHEN** a client with a Gateway key posts a Responses request to `/api/v1/responses`
- **THEN** it answers in the Responses wire format with the same status mapping as `/api/openai/v1/responses`, and one usage row is recorded

#### Scenario: Messages call on the unified namespace

- **WHEN** a client posts a Messages request to `/api/v1/messages` with an `x-api-key` Gateway key
- **THEN** it answers in the Messages wire format ending in `message_stop`, as `/api/anthropic/v1/messages` does

#### Scenario: Unified models listing negotiates shape by client

- **WHEN** `GET /api/v1/models` arrives with an `anthropic-version` header, and when it arrives without one
- **THEN** the first answers the Anthropic models shape and the second the OpenAI models shape, both listing the same routable chat models

#### Scenario: Namespaced routes keep working

- **WHEN** a client calls `/api/openai/v1/responses` or `/api/anthropic/v1/messages` as before
- **THEN** the answers are unchanged by the alias routes
