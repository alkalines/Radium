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

### Requirement: Redirected Interactions requests use the existing Gateway access boundary

The Gateway SHALL apply the same key authorization, model visibility and usage accounting to redirected Gemini Interactions as to direct requests. Redirect MUST NOT enable server-side conversation state.

#### Scenario: Discovery and streamed follow-up use the same Worker identity

- **WHEN** a redirected client lists models at `/api/google/v1beta/models` and sends two successful streamed prompts with explicit history to `/api/google/v1beta/interactions` under the same Worker key
- **THEN** it sees only routable chat models, receives streamed Interaction steps and each generation is accounted for once under that key

#### Scenario: Redirect does not bypass key revocation

- **WHEN** the Worker key is revoked after model discovery and the client sends its next Interactions request
- **THEN** the Gateway denies the request before contacting an upstream
