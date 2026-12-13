# Gateway spec delta

## ADDED Requirements

### Requirement: The Gateway serves an Anthropic Messages surface

`POST /api/anthropic/v1/messages` SHALL accept Anthropic Messages requests (JSON and `stream: true` SSE) for any routable chat model and answer in the Messages wire format, including its named streaming events ending in `message_stop`. Errors SHALL use the Anthropic error envelope with the same HTTP status mapping as Chat Completions, and thinking, tool-use, and tool-result blocks SHALL round-trip unmodified where the routed provider issued them.

#### Scenario: Messages request streams and records usage once

- **WHEN** a client sends a streaming Messages request for a routable model
- **THEN** the response is the Messages SSE event sequence ending in `message_stop`, and exactly one usage row is recorded for the committed attempt

#### Scenario: Missing max_tokens uses the offer limit

- **WHEN** a Messages request omits `max_tokens`
- **THEN** it is served with the routed offer's `max_output` as the generation limit instead of being refused

#### Scenario: Invalid key refused on the Messages surface

- **WHEN** a Messages request carries a revoked Gateway key in either `x-api-key` or `Authorization: Bearer`
- **THEN** it is refused with 401 without contacting any upstream, exactly as on Chat Completions

### Requirement: The Gateway serves an OpenAI Responses surface

`POST /api/openai/v1/responses` SHALL accept Open Responses-shaped requests for any routable chat model and answer with typed `output` items (message, reasoning, function call), streaming named `response.*` events ending in a terminal event when `stream: true`. `previous_response_id` and `store: true` SHALL be refused with explicit 400s rather than silently dropped, and errors SHALL use the OpenAI envelope with the Chat Completions status mapping.

#### Scenario: Responses request returns typed output items

- **WHEN** a client sends a non-streaming Responses request that calls a function tool
- **THEN** the response `output` contains a `function_call` item with the tool name, call id, and JSON arguments, and one usage row is recorded

#### Scenario: previous_response_id is refused explicitly

- **WHEN** a Responses request carries `previous_response_id`
- **THEN** the Gateway answers 400 naming the unsupported field and contacts no upstream, instead of answering as if the prior turn did not exist

### Requirement: The Gateway serves a Gemini Interactions surface

`POST /api/google/v1beta/interactions` SHALL accept Interactions requests for any routable chat model and answer with an Interaction whose `steps` are the generated thought, function call/result, and `model_output` steps, streaming step events when `stream: true`. The surface SHALL be stateless: `previous_interaction_id` and `background: true` SHALL be refused with explicit 400s, and errors SHALL use the Google error envelope with the Chat Completions status mapping.

#### Scenario: Interactions request returns steps

- **WHEN** a client sends an Interactions request with a user input step against a routable model
- **THEN** the response is an Interaction containing the model's output step with its text, and one usage row is recorded

#### Scenario: Chained interaction is refused explicitly

- **WHEN** an Interactions request carries `previous_interaction_id`
- **THEN** the Gateway answers 400 naming the unsupported field and contacts no upstream

### Requirement: Every protocol surface shares authentication, listing, and settlement

All Gateway surfaces SHALL authenticate with the same Gateway key read (revocation effective on the next call on any surface), list the same routable set in each surface's models listing, settle each committed completion with exactly one usage row and capture when enabled, apply the same routing and cooldowns, and never retry after emitted stream output. A model that is not routable SHALL be absent from every listing and refused on every surface.

#### Scenario: Revocation applies across surfaces

- **WHEN** a Gateway key is revoked after a successful Chat Completions call
- **THEN** the next Messages, Responses, and Interactions calls with that key are refused without contacting any upstream

#### Scenario: Tombstoned provider disappears from every surface

- **WHEN** an owner tombstones a provider
- **THEN** its models are absent from both model listings and completions to them fail as unroutable on every surface

### Requirement: Protocol controls survive routing

The Gateway SHALL honor workspace provider filters, ordering, sorting, fallback, parameter requirements, price ceilings and session affinity across protocols. It SHALL support ordered model alternatives and opt-in routing metadata without exposing credentials. Unsupported explicit controls MUST NOT silently weaken the request. File, document, audio and video inputs SHALL use HTTP(S) URLs only, forwarded without downloading them on the Gateway. Inline images remain supported.

#### Scenario: Restricted fallback

- **WHEN** the primary model cannot serve a request and the client lists fallback models and a provider allowlist
- **THEN** the Gateway tries eligible alternatives in order under the same restrictions, never after stream commitment, and reports the served model

#### Scenario: URL-only documents

- **WHEN** a client sends a PDF URL
- **THEN** the Gateway forwards the URL to an eligible provider or reports a capability error, and refuses inline documents and provider file ids

### Requirement: Clients can replay and interpret provider results

The Gateway SHALL preserve signed and encrypted reasoning for stateless continuation, client function results, strict schemas, supported sampling, cache, reasoning and parallel-call controls, and native token breakdowns. Responses SHALL preserve configuration, metadata, supported includes and compaction history and number stream events in order.

#### Scenario: Truncated Responses stream

- **WHEN** a generation reaches its output limit
- **THEN** the client receives the partial output with incomplete status, the reason and a numbered incomplete terminal event rather than success

#### Scenario: Signed tool continuation

- **WHEN** a client replays signed reasoning with a tool call and a multimodal result
- **THEN** the original signature and ordered content reach a compatible provider without being flattened or discarded

### Requirement: Gemini generation is stateless

Interactions SHALL disable upstream storage and honor native thinking, output format, modality, tier and function controls.

#### Scenario: Mixed media in stateless generation

- **WHEN** a Gemini call requests text and media without specifying storage
- **THEN** the upstream request disables storage and the client receives text and media in generation order, preserving provider URIs

### Requirement: Model discovery honors protocol pagination

Google model discovery and paginated Messages discovery SHALL expose the same routable set as Chat Completions.

#### Scenario: Model cursors

- **WHEN** a client follows successive Google page tokens or Messages model cursors
- **THEN** each routable model appears once for an unchanged catalogue and an invalid cursor returns 400

### Requirement: Stream commitment precedes token timing

The Gateway SHALL settle committed streams even when no text token arrives.

#### Scenario: Early committed failure

- **WHEN** a stream fails after its opening payload but before its first text delta
- **THEN** exactly one usage record is settled without retry and cancellation and finish information reflect the actual outcome

## MODIFIED Requirements

### Requirement: OpenAI-compatible routes speak the wire format

`POST /api/openai/v1/chat/completions` (JSON + SSE) and `GET /api/openai/v1/models` SHALL serve third-party clients, alongside this capability's Anthropic Messages, OpenAI Responses, and Gemini Interactions surfaces. Configuration errors answer `{ error: { message, code, status } }` with 404 (unknown model) or 400 (no provider/credential, unsupported tier/mode); an aborted client request answers 499. The server MUST NOT retry after emitted stream output.

#### Scenario: JSON and SSE both record usage

- **WHEN** a completion runs in JSON mode and another in SSE mode against a fake upstream
- **THEN** each inserts exactly one usage row and the SSE stream commits only on the winning attempt's first payload
