# Gateway

## Purpose

Model routing boundary: workspace providers, credentials, the model
catalogue, API keys, routing state, credential limits, ChatGPT
subscriptions, and the OpenAI-compatible HTTP surface. Connects
machines/model endpoints, providers, and accounts through a single endpoint;
distinguishes protocol adapter, model mapping, endpoint, credential/account,
and schedulable upstream.

## Requirements

### Requirement: The routable set has one definition

A provider is routable for a model iff it is enabled, not deleted, allowed for the model, offers it, the offer is not marked unavailable by the provider's last successful native-listing sync, and it has at least one enabled credential. `resolveRoutableProviders`, `gateway.models.available`, every surface's models listing, and default/title-model validation MUST all use this one condition. An offer with no recorded sync result reads as available.

#### Scenario: Tombstoned provider disappears everywhere

- **WHEN** an owner tombstones a provider
- **THEN** it is absent from `/v1/models`, from `gateway.models.available`, and completions to its models fail as unroutable

#### Scenario: Unavailable offer disappears everywhere

- **WHEN** a successful sync finds a model absent from the provider's native listing and marks its offer unavailable
- **THEN** the model is absent from every listing and the picker for that provider, and a completion naming it fails as unroutable when no other provider offers it

### Requirement: Routing state is advisory and atomic

Cursors, session affinity, and cooldowns SHALL live in Valkey
(`routing:{ws}:…`, one cluster slot per workspace) with TTLs replacing prune
crons. Pick/report use MGET + TypeScript policy + one Lua CAS write; after 8
conflicts the state write is dropped (fairness may suffer, availability never
does). The `recordedAt`/`dispatchedAt` rule is preserved.

#### Scenario: Cooldown after 429

- **WHEN** an upstream answers 429 for a credential/model
- **THEN** it enters cooldown, failover tries the next target, and the owner routing view shows the cooldown

### Requirement: API keys are hashed and revocation is immediate

Gateway keys SHALL be stored as SHA-512 hex (imported keys keep working).
Authentication is one indexed read joined with the workspace, so revocation
or workspace archival applies on the next call. Legacy `keys`/`balances`
paths do not exist.

#### Scenario: Revoked key refused on next call

- **WHEN** a key is revoked and a completion is attempted with it
- **THEN** the call is refused without contacting any upstream

### Requirement: OpenAI-compatible routes speak the wire format

`POST /api/openai/v1/chat/completions` (JSON + SSE) and `GET /api/openai/v1/models` SHALL serve third-party clients alongside Anthropic Messages, OpenAI Responses, and Gemini Interactions. Configuration errors answer `{ error: { message, code, status } }` with 404 (unknown model) or 400 (no provider/credential, unsupported tier/mode); an aborted client request answers 499. The server MUST NOT retry after emitted stream output or repeat side-effecting work without an explicit policy.

#### Scenario: JSON and SSE both record usage

- **WHEN** a completion runs in JSON mode and another in SSE mode against a fake upstream
- **THEN** each inserts exactly one usage row and the SSE stream commits only on the winning attempt's first payload

### Requirement: Usage recording is one statement per completion

`recordCompletion` SHALL be a single CTE statement (model by slug, credential
only if it still exists, reported/served-quote/estimated cost,
`budget_pending_at` when the credential has a budget). Usage/cost records
are operational estimates, never prepaid charges.

#### Scenario: Deleted credential still settles

- **WHEN** a credential is deleted while its completion is in flight
- **THEN** the usage row is recorded without the credential and without failing the response

### Requirement: Credential limits are polled and evented

`credential_limits` meters SHALL be recomputed by the limits poll task
(~1 minute for budgets), with limit events recorded through the same seam
that notifies the owner. Only `insertCredential` creates limit rows;
imported credentials gain theirs at import time.

#### Scenario: Budget meter recomputes after poll

- **WHEN** usage pushes a credential over a budget threshold and the poll task runs
- **THEN** the meter is recomputed and a limit event exists for the owner

### Requirement: Credentials are write-only and masked

Credential secret values SHALL live in the Secret Store, read by routing only
for the single picked credential. Clients see metadata and masked previews
only; authors/models catalogue rows are global and insert-only from imports —
a workspace cannot rewrite another workspace's metadata.

#### Scenario: Member cannot read a secret

- **WHEN** any client (owner included) requests a credential's secret value
- **THEN** no value is returned (metadata/preview only), while routing still decrypts the picked credential server-side

### Requirement: ChatGPT subscriptions are encrypted sessions

Subscription sessions SHALL be Secret Store rows under
`subscription:openai-codex` (encrypted at rest), expiring reads as absent and
prunable hourly. The routes require the optional `LWC_SECRET` (503 without
it) and cookie-session ownership of `?workspace=`.

#### Scenario: Expired session reads as absent

- **WHEN** a stored subscription session passes its expiry
- **THEN** subscription calls behave as if no session exists

### Requirement: A reported local model becomes a provider only by owner registration

A model reported from a Worker SHALL become routable only when the workspace owner explicitly registers the reported endpoint as a Gateway provider through the existing provider path, using the upstream id the engine reported. Registration MUST NOT happen automatically on pull or report.

#### Scenario: Pulling a model does not register it

- **WHEN** a model finishes pulling on a Worker
- **THEN** it is absent from `/v1/models` and `gateway.models.available` until the owner registers the local provider

#### Scenario: Registered local provider follows the routable set

- **WHEN** the owner tombstones or disables a registered local provider
- **THEN** its models disappear from the model lists and completions to them fail as unroutable, like any provider

#### Scenario: Local models register under the one Radium Local AI provider

- **WHEN** the owner registers a reported local model
- **THEN** it is offered by the workspace's single provider named Radium Local AI (slug `radium-local-ai`), created once and merged into thereafter — one physical provider for every Worker, engine and model in the workspace, carrying the shared `radium-local-ai` catalogue identity. Each offer records the endpoint of the engine serving it, and the server's custom local-AI provider dispatches the upstream model id to that endpoint. Providers registered under the earlier per-Worker/per-backend scheme keep their offers untouched until the owner removes them; nothing is rewritten automatically

#### Scenario: A flavor or custom ID registers as its own catalogue model

- **WHEN** the owner registers with the autogenerated registered ID edited to add a flavor suffix (for example `:Testing3`) or replaced with a custom ID
- **THEN** the catalogue slug and display name derive from the edited ID while the upstream id sent to the engine stays the reported one, the flavor coexists beside the base registration as a distinct catalogue model, and re-registering the same ID updates that one offer

#### Scenario: Registering another local model keeps the earlier offers

- **WHEN** the owner registers a second model or flavor under a Radium Local AI provider that already offers a local model
- **THEN** the earlier offer remains on the provider beside the new one, instead of the new registration replacing the provider's whole model set

#### Scenario: The same catalogue model from two engines coexists under the one provider

- **WHEN** the owner registers the same catalogue model from two engines on one Worker (for example Docker Model Runner and vLLM (Docker), on different endpoints)
- **THEN** the Radium Local AI provider carries two offers of that model, one per engine endpoint; routing prefers the offer whose engine reports the model loaded within its tier, a failed attempt fails over to the sibling offer, and a cooldown taken against one engine's offer does not cool down the other. The picker and usage records still name the one provider

#### Scenario: A local offer without its engine endpoint is refused

- **WHEN** an import or merge adds a Radium Local AI offer carrying no endpoint, an endpoint on any other provider's offer, or a second local provider under a different slug
- **THEN** the write is refused, so no offer can be stored that the provider's endpoint selection could never reach

### Requirement: Local offers register their effective context, not the model's maximum

A provider registered from a local engine SHALL record the profile's effective served context length for that offer. If the profile's context later changes, the offer SHALL be reported as drifted until re-registered or updated, and a model whose trained maximum exceeds the served context MUST NOT be advertised at the trained maximum.

#### Scenario: 8k profile does not advertise 128k

- **WHEN** a model trained for 128k is loaded with an 8k profile and registered from its Worker
- **THEN** the Gateway offer carries 8k, and raising the profile to 32k shows as drift until the offer is updated

### Requirement: The same local model on many Workers distributes by existing routing, residency-aware

When several registered local offers offer the same catalogue model — sibling offers of the one Radium Local AI provider on different engine endpoints, or offers of several local providers — selection SHALL use the existing routing machinery unchanged, with one addition: within an equal tier, offers whose Worker reports the model loaded SHALL be preferred over unloaded ones. Local signals MUST NOT override an explicit provider pin.

#### Scenario: Loaded Worker wins over cold Worker

- **WHEN** two Workers offer the same model, one reports it loaded and one unloaded, with equal routing priority
- **THEN** the request goes to the loaded Worker without waiting for a cold load on the other

#### Scenario: Distribution spreads across loaded Workers

- **WHEN** three Workers report the same model loaded under round-robin
- **THEN** successive requests rotate across them by the existing strategy, and a Worker whose endpoint dies cools down while the others keep serving

### Requirement: Local models carry explicit zero pricing

Models of a provider registered from a Worker-local engine SHALL be recorded with explicit zero rates, so usage recording still writes exactly one usage row per completion with zero cost rather than inheriting another provider's quote or failing for a missing price. Local usage records remain operational estimates (here, zero), never prepaid charges.

#### Scenario: Local completion records one zero-cost usage row

- **WHEN** a completion runs against a registered local model in JSON mode and another in SSE mode
- **THEN** each inserts exactly one usage row priced zero, and no upstream billing path is contacted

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

### Requirement: The Gateway serves an embeddings surface

`POST /api/openai/v1/embeddings` SHALL accept a Gateway-key request with a model slug, `input` as a string or string array, and optional `dimensions`, `encoding_format`, and `user`, answering one vector per input in request order with token usage. Errors SHALL use the OpenAI envelope with the completions status mapping, and input count and size SHALL be bounded explicitly with 400 beyond the bound.

#### Scenario: Batch embeddings return in order with usage

- **WHEN** a client embeds three strings in one request against a fake upstream
- **THEN** the response carries three vectors at indexes 0, 1, 2 in order, usage prompt tokens equal the upstream-reported input tokens, and exactly one usage row is recorded

#### Scenario: Base64 encoding is honored

- **WHEN** a client requests `encoding_format: "base64"`
- **THEN** each vector is encoded as base64 floats and decodes to the same values the float form would carry

#### Scenario: Dimensions are honored or refused

- **WHEN** a client requests `dimensions` the routed offers do not support
- **THEN** the call fails over across offers like a completion and, if none support it, answers an explicit capability 400 without returning wrong-size vectors as if they matched

### Requirement: Model type separates completions from embeddings

A catalogue model of type `embedding` SHALL be routable only through the embeddings surface, and a model of type `chat` only through the completion surfaces; the wrong operation for a model's type SHALL be refused with an explicit 400 before any upstream call. Chat model listings SHALL exclude embedding models, and catalogue import SHALL classify embedding models as type `embedding` by default while keeping the type editable before submission.

#### Scenario: Wrong surface for the type is refused

- **WHEN** a client calls `/embeddings` with a chat model slug, or `/chat/completions` with an embedding model slug
- **THEN** the Gateway answers 400 naming the mismatch and contacts no upstream

#### Scenario: Imported embedding model lands as embedding type

- **WHEN** an owner imports a provider whose catalogue includes an embedding model
- **THEN** the mapped global model defaults to type `embedding`, appears in no chat listing, and is servable through `/embeddings` once the provider has a credential

### Requirement: Embedding usage is recorded by kind, priced on input

Each committed embeddings call SHALL record exactly one usage row distinguished from completions (kind `embedding`), with prompt tokens from the upstream-reported input tokens, zero completion tokens, and cost estimated from the offer's input rate. Usage records remain operational estimates, never prepaid charges, and failed attempts record no row, matching completion settlement.

#### Scenario: Embedding call settles once at the input rate

- **WHEN** an embeddings call succeeds after one offer fails over
- **THEN** exactly one `embedding`-kind row exists for the winning offer with the estimated input-token cost, and the failed attempt left no row

#### Scenario: Opted-in capture stores full embedding inputs and vectors

- **WHEN** capture is enabled for the key's workspace with input and output recording on, and an embeddings call succeeds over HTTP
- **THEN** the captured request holds the full sealed inputs and the complete served vectors in the requested encoding (no truncation), the row reads as kind `embedding` in Gateway Logs and Activity, and with either record flag off the corresponding side is stored as fingerprints/metadata only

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

### Requirement: Connector execution matches the Playground

Harness calls SHALL enforce current workspace access, operation-specific model routing and the same input bounds and settlement as the Playground.

#### Scenario: Wrong model type

- **WHEN** a Harness call names a chat model for embeddings
- **THEN** Gateway refuses the request without substituting another model or charging usage

### Requirement: Playground calls run owner-only through the shared services

The `gateway.playground` procedures SHALL require workspace ownership server-side, derive the workspace from the verified session (never client-supplied ids), and execute through the same decisions/extractions/embeddings services and bounds as the HTTP surfaces, via the normal Gateway capture and settlement workflow. Each committed call SHALL record exactly one usage row of its kind, and responses SHALL NOT contain credential values.

#### Scenario: Member cannot run a playground call

- **WHEN** a workspace member calls a playground procedure directly
- **THEN** the server refuses it, and no upstream is contacted and no usage row is written

#### Scenario: Playground decisions call settles and captures like the HTTP surface

- **WHEN** the owner runs a decisions question from the Playground against a fake upstream with workspace capture enabled
- **THEN** the typed answers return to the panel, exactly one `decisions`-kind usage row is recorded through normal settlement, and a telemetry request is captured under the workspace record flags with owner attribution

#### Scenario: Capture disabled means no capture record

- **WHEN** the owner runs a Playground call while workspace telemetry is disabled
- **THEN** no telemetry request is stored for it, while its usage row still records normally

#### Scenario: Playground extraction call settles like the HTTP surface

- **WHEN** the owner runs an extractions request from the Playground against a fake upstream
- **THEN** the typed answers return to the panel, exactly one `decisions`-kind usage row is recorded through normal settlement, and the extractions model list holds the same decisions-type models as decisions

#### Scenario: Rerun a saved generation

- **WHEN** the owner explicitly resends a saved request
- **THEN** the Gateway checks current access and routability and settles the new committed call once

### Requirement: Playground model choices are routable models of the right type

Each pane's model picker SHALL list only models the workspace can currently route for that operation, using the same routable-set definition as every other listing. A model that stops being routable SHALL disappear from the picker, and a call naming an unroutable or wrong-type model SHALL be refused explicitly instead of silently substituting another model.

#### Scenario: Tombstoned provider's model leaves the picker

- **WHEN** the owner tombstones the only provider offering the selected embedding model
- **THEN** that model is no longer offered in the Embeddings pane, and submitting the stale selection answers an explicit refusal rather than calling another provider

### Requirement: Cloud sessions are private to the current owner

Gateway SHALL save successful non-temporary Playground runs for the authenticated owner and workspace. Only that owner may read or delete them. Saving failures SHALL NOT cause another upstream call.

#### Scenario: Open on another device

- **WHEN** the same owner opens the workspace on another device
- **THEN** saved generations are available until deleted or evicted, and temporary generations are absent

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

The owner's provider and model views SHALL show, per provider, assignment results or sync errors, and per offer whether it is available, unavailable, or never synced. Members MUST NOT see credential-derived sync errors beyond the model availability the routable set already shows them.

#### Scenario: Owner sees why a model vanished

- **WHEN** a model stops being routable because a sync marked its only offer unavailable
- **THEN** the owner's model view names the provider and shows the unavailable offer, while members see only that the model is unavailable to pick

#### Scenario: Repeated sync failures stay visible without routing impact

- **WHEN** scheduled syncs for a provider fail repeatedly
- **THEN** the owner view shows the failure, and generation through existing offers is unaffected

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
